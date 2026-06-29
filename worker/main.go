package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"sync"
	"time"

	"github.com/bluenviron/gortsplib/v5"
	"github.com/bluenviron/gortsplib/v5/pkg/base"
	"github.com/bluenviron/gortsplib/v5/pkg/description"
	"github.com/bluenviron/gortsplib/v5/pkg/format"
	"github.com/bluenviron/gortsplib/v5/pkg/format/rtph264"
	"github.com/google/uuid"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
	"github.com/redis/go-redis/v9"
)

var (
	WorkerAddress = "http://localhost:8081"
	RedisURL      = "redis://localhost:6379"
)

type CameraSession struct {
	RtspURL       string
	StreamHash    string
	RtspClient    *gortsplib.Client
	Track         *webrtc.TrackLocalStaticRTP
	Peers         map[string]*webrtc.PeerConnection
	PeerCameraIDs map[string]string
	CameraIDs     map[string]bool
	LastAlertTime time.Time
	FmCmd         *exec.Cmd
	FmStdin       io.WriteCloser
	Mutex         sync.RWMutex
}

type SessionManager struct {
	Sessions map[string]*CameraSession
	Mutex    sync.Mutex
	Redis    *redis.Client
}

type AlertEvent struct {
	CameraID  string    `json:"camera_id"`
	Status    string    `json:"status"`
	CreatedAt time.Time `json:"created_at"`
}

var sessionManager *SessionManager

func NewSessionManager(rdb *redis.Client) *SessionManager {
	return &SessionManager{
		Sessions: make(map[string]*CameraSession),
		Redis:    rdb,
	}
}

func (sm *SessionManager) RemoveSession(rtspURL string, streamHash string) {
	sm.Mutex.Lock()
	defer sm.Mutex.Unlock()

	session, exists := sm.Sessions[rtspURL]
	if exists {
		if session.FmStdin != nil {
			session.FmStdin.Close()
		}
		if session.FmCmd != nil {
			session.FmCmd.Process.Kill()
		}
		delete(sm.Sessions, rtspURL)
	}

	ctx := context.Background()
	routingKey := fmt.Sprintf("camera:routing:%s", streamHash)
	err := sm.Redis.Del(ctx, routingKey).Err()
	if err != nil {
		log.Printf("failed to remove redis routing key for stream hash %s: %v", streamHash, err)
	}
}

func (s *CameraSession) AddPeer(peerID string, pc *webrtc.PeerConnection, cameraID string) {
	s.Mutex.Lock()
	defer s.Mutex.Unlock()
	s.Peers[peerID] = pc
	s.PeerCameraIDs[peerID] = cameraID
	s.CameraIDs[cameraID] = true
}

func (s *CameraSession) RemovePeer(peerID string) {
	s.Mutex.Lock()
	defer s.Mutex.Unlock()

	if pc, ok := s.Peers[peerID]; ok {
		pc.Close()
		delete(s.Peers, peerID)
	}

	camID, exists := s.PeerCameraIDs[peerID]
	if exists {
		delete(s.PeerCameraIDs, peerID)

		stillUsed := false
		for _, activeCamID := range s.PeerCameraIDs {
			if activeCamID == camID {
				stillUsed = true
				break
			}
		}
		if !stillUsed {
			delete(s.CameraIDs, camID)
		}
	}

	if len(s.Peers) == 0 {
		if s.RtspClient != nil {
			s.RtspClient.Close()
		}
		if s.FmStdin != nil {
			s.FmStdin.Close()
		}
		if s.FmCmd != nil {
			s.FmCmd.Process.Kill()
		}
		go sessionManager.RemoveSession(s.RtspURL, s.StreamHash)
	}
}

type NegotiateRequest struct {
	CameraID   string `json:"camera_id"`
	RtspURL    string `json:"rtsp_url"`
	StreamHash string `json:"stream_hash"`
	SDPOffer   string `json:"sdp_offer"`
}

type NegotiateResponse struct {
	SDPAnswer string `json:"sdp_answer"`
}

func handleNegotiate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req NegotiateRequest
	err := json.NewDecoder(r.Body).Decode(&req)
	if err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if req.CameraID == "" || req.RtspURL == "" || req.StreamHash == "" || req.SDPOffer == "" {
		http.Error(w, "camera_id, rtsp_url, stream_hash, and sdp_offer are required", http.StatusBadRequest)
		return
	}

	sessionManager.Mutex.Lock()
	session, exists := sessionManager.Sessions[req.RtspURL]
	sessionManager.Mutex.Unlock()

	if !exists {
		var err error
		session, err = startCameraSession(req.StreamHash, req.RtspURL)
		if err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
			return
		}

		sessionManager.Mutex.Lock()
		sessionManager.Sessions[req.RtspURL] = session
		sessionManager.Mutex.Unlock()

		ctx := context.Background()
		routingKey := fmt.Sprintf("camera:routing:%s", req.StreamHash)
		err = sessionManager.Redis.Set(ctx, routingKey, WorkerAddress, 0).Err()
	}

	peerConnection, err := webrtc.NewPeerConnection(webrtc.Configuration{
		ICEServers: []webrtc.ICEServer{
			{
				URLs: []string{"stun:stun.l.google.com:19302"},
			},
		},
	})
	if err != nil {
		http.Error(w, fmt.Sprintf("PeerConnection error: %v", err), http.StatusInternalServerError)
		return
	}

	peerID := uuid.New().String()

	rtpSender, err := peerConnection.AddTrack(session.Track)
	if err != nil {
		peerConnection.Close()
		http.Error(w, fmt.Sprintf("add track error: %v", err), http.StatusInternalServerError)
		return
	}

	go func() {
		buf := make([]byte, 1500)
		for {
			if _, _, err := rtpSender.Read(buf); err != nil {
				return
			}
		}
	}()

	peerConnection.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateClosed ||
			state == webrtc.PeerConnectionStateFailed ||
			state == webrtc.PeerConnectionStateDisconnected {
			session.RemovePeer(peerID)
		}
	})

	err = peerConnection.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer,
		SDP:  req.SDPOffer,
	})
	if err != nil {
		peerConnection.Close()
		http.Error(w, fmt.Sprintf("remote description setting error: %v", err), http.StatusInternalServerError)
		return
	}

	answer, err := peerConnection.CreateAnswer(nil)
	if err != nil {
		peerConnection.Close()
		http.Error(w, fmt.Sprintf("create answer error: %v", err), http.StatusInternalServerError)
		return
	}

	err = peerConnection.SetLocalDescription(answer)
	if err != nil {
		peerConnection.Close()
		http.Error(w, fmt.Sprintf("local description setting error: %v", err), http.StatusInternalServerError)
		return
	}

	session.AddPeer(peerID, peerConnection, req.CameraID)

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(NegotiateResponse{
		SDPAnswer: answer.SDP,
	})
}

func startCameraSession(streamHash string, rtspURL string) (*CameraSession, error) {
	session, err := startCameraSessionInternal(streamHash, rtspURL, true)
	if err == nil {
		return session, nil
	}
	return startCameraSessionInternal(streamHash, rtspURL, false)
}

func startCameraSessionInternal(streamHash string, rtspURL string, useOriginalURL bool) (*CameraSession, error) {
	u, err := base.ParseURL(rtspURL)
	if err != nil {
		return nil, fmt.Errorf("invalid RTSP URL: %w", err)
	}

	protoTCP := gortsplib.ProtocolTCP
	c := &gortsplib.Client{
		Scheme:    u.Scheme,
		Host:      u.Host,
		Protocol:  &protoTCP,
		UserAgent: "VLC/3.0.16",
	}

	err = c.Start()
	if err != nil {
		return nil, fmt.Errorf("failed to connect to RTSP host: %w", err)
	}

	desc, _, err := c.Describe(u)
	if err != nil {
		c.Close()
		return nil, fmt.Errorf("failed to describe RTSP feed: %w", err)
	}

	var h264Format *format.H264
	var h264Media *description.Media
	for _, media := range desc.Medias {
		for _, form := range media.Formats {
			if f, ok := form.(*format.H264); ok {
				h264Format = f
				h264Media = media
				break
			}
		}
	}

	if h264Format == nil {
		c.Close()
		return nil, fmt.Errorf("RTSP stream does not contain H.264 video")
	}

	setupBaseURL := desc.BaseURL
	if useOriginalURL {
		setupBaseURL = u
	}

	_, err = c.Setup(setupBaseURL, h264Media, 0, 0)
	if err != nil {
		c.Close()
		return nil, fmt.Errorf("failed to setup H.264 video stream: %w", err)
	}

	track, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeH264,
	}, fmt.Sprintf("video-%s", streamHash), "pion")
	if err != nil {
		c.Close()
		return nil, fmt.Errorf("WebRTC track error: %w", err)
	}

	h264Dec, err := h264Format.CreateDecoder()
	if err != nil {
		c.Close()
		return nil, fmt.Errorf("H264 depacketizer error: %w", err)
	}

	cmd := exec.Command("ffmpeg",
		"-f", "h264",
		"-i", "pipe:0",
		"-f", "rawvideo",
		"-pix_fmt", "rgb24",
		"-vf", "fps=1,scale=320:320",
		"-",
	)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		c.Close()
		return nil, fmt.Errorf("failed to create ffmpeg stdin pipe: %w", err)
	}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		c.Close()
		return nil, fmt.Errorf("failed to create ffmpeg stdout pipe: %w", err)
	}

	err = cmd.Start()
	if err != nil {
		stdin.Close()
		stdout.Close()
		c.Close()
		return nil, fmt.Errorf("failed to start ffmpeg subprocess: %w", err)
	}

	if h264Format.SPS != nil {
		_, _ = stdin.Write([]byte{0, 0, 0, 1})
		_, _ = stdin.Write(h264Format.SPS)
	}
	if h264Format.PPS != nil {
		_, _ = stdin.Write([]byte{0, 0, 0, 1})
		_, _ = stdin.Write(h264Format.PPS)
	}

	c.OnPacketRTPAny(func(medi *description.Media, forma format.Format, pkt *rtp.Packet) {
		if _, ok := forma.(*format.H264); ok {
			track.WriteRTP(pkt)

			nalus, err := h264Dec.Decode(pkt)
			if err == nil {
				for _, nalu := range nalus {
					_, _ = stdin.Write([]byte{0, 0, 0, 1})
					_, _ = stdin.Write(nalu)
				}
			} else if !errors.Is(err, rtph264.ErrMorePacketsNeeded) {
				log.Printf("h264 decoder error: %v", err)
			}
		}
	})

	_, err = c.Play(nil)
	if err != nil {
		stdin.Close()
		stdout.Close()
		_ = cmd.Process.Kill()
		c.Close()
		return nil, fmt.Errorf("failed to send PLAY command: %w", err)
	}

	session := &CameraSession{
		RtspURL:       rtspURL,
		StreamHash:    streamHash,
		RtspClient:    c,
		Track:         track,
		Peers:         make(map[string]*webrtc.PeerConnection),
		PeerCameraIDs: make(map[string]string),
		CameraIDs:     make(map[string]bool),
		FmCmd:         cmd,
		FmStdin:       stdin,
	}

	go func() {
		buf := make([]byte, 307200)
		for {
			_, err := io.ReadFull(stdout, buf)
			if err != nil {
				log.Printf("[Detection] Stopped reading frames for stream %s (EOF/Stop)", rtspURL)
				return
			}

			session.Mutex.RLock()
			cooldownActive := time.Since(session.LastAlertTime) < 10*time.Second
			session.Mutex.RUnlock()

			if cooldownActive {
				continue
			}

			if globalDetector != nil {
				detected, err := globalDetector.DetectPerson(buf)
				if err != nil {
					log.Printf("[Detection] Inference error on stream %s: %v", rtspURL, err)
					continue
				}
				if detected {
					session.Mutex.Lock()
					session.LastAlertTime = time.Now()
					activeCams := make([]string, 0, len(session.CameraIDs))
					for camID := range session.CameraIDs {
						activeCams = append(activeCams, camID)
					}
					session.Mutex.Unlock()

					log.Printf("[ALERT] PERSON DETECTED AT CAMERA URL: %s. Active camera IDs for stream: %v", rtspURL, activeCams)

					go func(cams []string) {
						ctx := context.Background()
						timestamp := time.Now()

						for _, camID := range cams {
							event := AlertEvent{
								CameraID:  camID,
								Status:    "person_detected",
								CreatedAt: timestamp,
							}

							payload, err := json.Marshal(event)
							if err != nil {
								log.Printf("Failed to marshal alert event: %v", err)
								continue
							}

							chanKey := fmt.Sprintf("camera:alerts:%s", camID)
							err = sessionManager.Redis.Publish(ctx, chanKey, payload).Err()
							if err != nil {
								log.Printf("Failed to publish alert to channel %s: %v", chanKey, err)
							}

							err = sessionManager.Redis.LPush(ctx, "alerts:queue", payload).Err()
							if err != nil {
								log.Printf("Failed to queue alert for DB: %v", err)
							}
						}
					}(activeCams)
				}
			}
		}
	}()

	go func() {
		err := c.Wait()
		log.Printf("RTSP stream client for stream %s stopped: %v", rtspURL, err)

		session.Mutex.Lock()
		for _, pc := range session.Peers {
			pc.Close()
		}
		session.Peers = make(map[string]*webrtc.PeerConnection)
		session.PeerCameraIDs = make(map[string]string)
		session.CameraIDs = make(map[string]bool)
		session.Mutex.Unlock()

		sessionManager.RemoveSession(rtspURL, streamHash)
	}()

	return session, nil
}

func main() {
	if envAddr := os.Getenv("WORKER_ADDRESS"); envAddr != "" {
		WorkerAddress = envAddr
	}
	if envRedis := os.Getenv("REDIS_URL"); envRedis != "" {
		RedisURL = envRedis
	}

	opt, err := redis.ParseURL(RedisURL)
	if err != nil {
		log.Fatalf("Invalid Redis URL: %v", err)
	}
	rdb := redis.NewClient(opt)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err = rdb.Ping(ctx).Result()
	if err != nil {
		log.Fatalf("Failed to ping Redis: %v", err)
	}
	log.Println("Connected to Redis successfully")

	err = InitDetector()
	if err != nil {
		log.Fatalf("Failed to initialize YOLO detector: %v", err)
	}
	defer CleanupDetector()

	sessionManager = NewSessionManager(rdb)

	err = rdb.Set(context.Background(), "worker:address", WorkerAddress, 0).Err()
	if err != nil {
		log.Printf("Warning: Failed to set worker address in Redis: %v", err)
	} else {
		log.Printf("Registered worker address: %s in Redis", WorkerAddress)
	}

	http.HandleFunc("/negotiate", handleNegotiate)

	log.Printf("Go surveillance worker listening on %s...", WorkerAddress)
	if err := http.ListenAndServe(":8081", nil); err != nil {
		log.Fatalf("HTTP server failed: %v", err)
	}
}
