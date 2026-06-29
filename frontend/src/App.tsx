import React, { useState, useEffect, useMemo, useRef } from "react";
import {
  ThemeProvider,
  createTheme,
  CssBaseline,
  Box,
  Container,
  Typography,
  TextField,
  Button,
  Paper,
  CircularProgress,
  AppBar,
  Toolbar,
  Fab,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogContentText,
  DialogActions,
  FormControlLabel,
  Switch,
  Grid,
  Card,
  CardContent,
  Chip,
  IconButton,
  Tooltip,
  InputBase,
  Menu,
  MenuItem,
} from "@mui/material";
import {
  Add as AddIcon,
  Search as SearchIcon,
  Logout as LogoutIcon,
  Close as CloseIcon,
  MoreVert as MoreVertIcon,
} from "@mui/icons-material";

const BACKEND_URL =
  import.meta.env.VITE_BACKEND_URL ||
  `${window.location.protocol}//${window.location.hostname}:3000`;
const TOKEN_KEY = "jwt_token";

function parseJwt(token: string) {
  try {
    const base64Url = token.split(".")[1];
    const base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/");
    const jsonPayload = decodeURIComponent(
      atob(base64)
        .split("")
        .map((c) => "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2))
        .join(""),
    );
    return JSON.parse(jsonPayload);
  } catch (e) {
    return null;
  }
}

const theme = createTheme({
  palette: {
    mode: "light",
    primary: {
      main: "#1976d2",
    },
  },
});

interface CameraFeedProps {
  camera: any;
  onStatusChange: (
    status: "connecting" | "live" | "stopped" | "error",
    tooltip: string,
  ) => void;
}

function CameraFeed({ camera, onStatusChange }: CameraFeedProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const [connectionState, setConnectionState] = useState<
    "disconnected" | "connecting" | "connected" | "failed"
  >("disconnected");
  const [streamError, setStreamError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    if (!camera.enabled) {
      setConnectionState("disconnected");
      onStatusChange("stopped", "Stopped");
      return;
    }

    const startStream = async () => {
      setConnectionState("connecting");
      onStatusChange("connecting", "Connecting");
      setStreamError(null);

      try {
        const token = localStorage.getItem(TOKEN_KEY);
        if (!token) throw new Error("Unauthenticated");

        const pc = new RTCPeerConnection({
          iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
        });
        pcRef.current = pc;

        pc.addTransceiver("video", { direction: "recvonly" });

        pc.ontrack = (event) => {
          if (!active) return;
          if (videoRef.current) {
            if (event.streams && event.streams[0]) {
              videoRef.current.srcObject = event.streams[0];
            } else {
              const newStream = new MediaStream([event.track]);
              videoRef.current.srcObject = newStream;
            }
          }
        };

        pc.onconnectionstatechange = () => {
          if (!active) return;
          switch (pc.connectionState) {
            case "connected":
              setConnectionState("connected");
              onStatusChange("live", "Live Feed");
              break;
            case "disconnected":
            case "failed":
              setConnectionState("failed");
              setStreamError("Feed Disconnected");
              onStatusChange("error", "Feed connection dropped");
              break;
            default:
              break;
          }
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        await new Promise<void>((resolve) => {
          if (pc.iceGatheringState === "complete") {
            resolve();
          } else {
            const checkState = () => {
              if (pc.iceGatheringState === "complete") {
                pc.removeEventListener("icegatheringstatechange", checkState);
                resolve();
              }
            };
            pc.addEventListener("icegatheringstatechange", checkState);
          }
        });

        if (!active) return;

        const res = await fetch(
          `${BACKEND_URL}/api/cameras/${camera.id}/signal`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ sdp_offer: pc.localDescription?.sdp }),
          },
        );

        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `Signaling error: ${res.status}`);
        }

        const data = await res.json();
        if (!active) return;

        await pc.setRemoteDescription(
          new RTCSessionDescription({
            type: "answer",
            sdp: data.sdp_answer,
          }),
        );
      } catch (err: any) {
        if (active) {
          setConnectionState("failed");
          setStreamError(err.message || "Initialization failed");
          onStatusChange("error", err.message || "Initialization failed");
        }
      }
    };

    startStream();

    return () => {
      active = false;
      if (pcRef.current) {
        pcRef.current.close();
        pcRef.current = null;
      }
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    };
  }, [camera.id, camera.enabled, camera.rtsp_url]);

  return (
    <Box
      sx={{
        width: "100%",
        height: 200,
        bgcolor: "#e0e0e0",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        position: "relative",
        overflow: "hidden",
        mb: 2,
      }}
    >
      {camera.enabled ? (
        <>
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            style={{
              width: "100%",
              height: "100%",
              objectFit: "contain",
              display: connectionState === "connected" ? "block" : "none",
            }}
          />
          {connectionState === "connecting" && (
            <Box
              sx={{
                position: "absolute",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 1,
              }}
            >
              <CircularProgress size={28} />
              <Typography variant="caption">Connecting Feed...</Typography>
            </Box>
          )}
          {connectionState === "failed" && (
            <Box sx={{ position: "absolute", px: 2, textAlign: "center" }}>
              <Typography variant="caption" color="error">
                {streamError}
              </Typography>
            </Box>
          )}
        </>
      ) : (
        <Typography variant="caption" color="text.secondary">
          Camera Disabled
        </Typography>
      )}
    </Box>
  );
}

interface CameraCardProps {
  camera: any;
  onOpenMenu: (e: React.MouseEvent<HTMLElement>, camera: any) => void;
  onOpenAlerts: (camera: any) => void;
}

function CameraCard({ camera, onOpenMenu, onOpenAlerts }: CameraCardProps) {
  const [status, setStatus] = useState<
    "connecting" | "live" | "stopped" | "error"
  >(camera.enabled ? "connecting" : "stopped");
  const [statusTooltip, setStatusTooltip] = useState<string>(
    camera.enabled ? "Connecting" : "Stopped",
  );
  const [alertCount, setAlertCount] = useState<number>(
    Number(camera.alert_count_1h) || 0,
  );

  useEffect(() => {
    if (!camera.enabled) {
      setAlertCount(Number(camera.alert_count_1h) || 0);
      return;
    }

    setAlertCount(Number(camera.alert_count_1h) || 0);

    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) return;

    const wsProto = BACKEND_URL.startsWith("https") ? "wss" : "ws";
    const backendHost = BACKEND_URL.replace(/^https?:\/\//i, "");
    const wsUrl = `${wsProto}://${backendHost}/api/cameras/${camera.id}/alerts/ws?token=${token}`;
    const ws = new WebSocket(wsUrl);

    ws.onmessage = (event) => {
      const alert = JSON.parse(event.data);
      if (alert.camera_id === String(camera.id)) {
        setAlertCount((prev) => {
          const nextVal = Number(prev) + 1;
          return nextVal;
        });
      }
    };

    return () => {
      ws.close();
    };
  }, [camera.id, camera.enabled, camera.alert_count_1h]);

  const getStatusColor = () => {
    switch (status) {
      case "connecting":
        return "#ffb300";
      case "live":
        return "#4caf50";
      case "stopped":
        return "#9e9e9e";
      case "error":
        return "#f44336";
      default:
        return "#9e9e9e";
    }
  };

  return (
    <Card variant="outlined" sx={{ bgcolor: "#ffffff" }}>
      <CardContent>
        <Box
          sx={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            mb: 1,
          }}
        >
          <Typography
            variant="h6"
            component="div"
            noWrap
            sx={{ fontWeight: "bold", flexGrow: 1, mr: 1 }}
          >
            {camera.name}
          </Typography>
          <IconButton size="small" onClick={(e) => onOpenMenu(e, camera)}>
            <MoreVertIcon fontSize="small" />
          </IconButton>
        </Box>

        <CameraFeed
          camera={camera}
          onStatusChange={(newStatus, tooltip) => {
            setStatus(newStatus);
            setStatusTooltip(tooltip);
          }}
        />

        <Typography variant="body2" color="text.secondary" gutterBottom noWrap>
          URL: {camera.rtsp_url}
        </Typography>
        {camera.location && (
          <Typography
            variant="body2"
            color="text.secondary"
            gutterBottom
            noWrap
          >
            Location: {camera.location}
          </Typography>
        )}
        <Box sx={{ mt: 2, display: "flex", alignItems: "center", gap: 1.5 }}>
          <Chip
            label={camera.enabled ? "Enabled" : "Disabled"}
            color={camera.enabled ? "success" : "default"}
            size="small"
            variant="outlined"
          />
          <Tooltip title={statusTooltip}>
            <Box
              sx={{
                width: 12,
                height: 12,
                borderRadius: "50%",
                bgcolor: getStatusColor(),
                flexShrink: 0,
                boxShadow: "0 0 4px rgba(0,0,0,0.15)",
                cursor: "pointer",
              }}
            />
          </Tooltip>

          {/* Interactive alert badge chip */}
          <Tooltip title="View alerts history">
            <Chip
              label={`${alertCount} Alerts (1h)`}
              color={alertCount > 0 ? "error" : "default"}
              size="small"
              onClick={() => onOpenAlerts(camera)}
              sx={{ cursor: "pointer", fontWeight: "bold" }}
            />
          </Tooltip>
        </Box>
      </CardContent>
    </Card>
  );
}

export default function App() {
  const [view, setView] = useState<"login" | "register" | "dashboard">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cameras, setCameras] = useState<any[]>([]);
  const [searchActive, setSearchActive] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingCamera, setEditingCamera] = useState<any | null>(null);
  const [camName, setCamName] = useState("");
  const [camRtsp, setCamRtsp] = useState("");
  const [camLocation, setCamLocation] = useState("");
  const [camEnabled, setCamEnabled] = useState(true);
  const [dialogLoading, setDialogLoading] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [menuAnchorEl, setMenuAnchorEl] = useState<null | HTMLElement>(null);
  const [selectedMenuCamera, setSelectedMenuCamera] = useState<any | null>(
    null,
  );
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [alertsDialogOpen, setAlertsDialogOpen] = useState(false);
  const [selectedAlertCamera, setSelectedAlertCamera] = useState<any | null>(
    null,
  );
  const [alertsList, setAlertsList] = useState<any[]>([]);
  const [alertsLoading, setAlertsLoading] = useState(false);
  const [alertsPage, setAlertsPage] = useState(1);
  const [alertsLimit] = useState(10);
  const [alertsTotal, setAlertsTotal] = useState(0);
  const [alertsFilterStart, setAlertsFilterStart] = useState("");
  const [alertsFilterEnd, setAlertsFilterEnd] = useState("");

  useEffect(() => {
    const token = localStorage.getItem(TOKEN_KEY);
    if (token) {
      const decoded = parseJwt(token);
      if (decoded && decoded.exp > Math.floor(Date.now() / 1000)) {
        setView("dashboard");
        fetchCameras();
      } else {
        localStorage.removeItem(TOKEN_KEY);
      }
    }
  }, []);

  const fetchCameras = async () => {
    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) return;

    const res = await fetch(`${BACKEND_URL}/api/cameras`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (res.ok) {
      const data = await res.json();
      setCameras(data);
    } else if (res.status === 401) {
      handleLogout();
    }
  };

  const handleLogout = () => {
    localStorage.removeItem(TOKEN_KEY);
    setView("login");
    setCameras([]);
    setUsername("");
    setPassword("");
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);

    const url =
      view === "login" ? `${BACKEND_URL}/login` : `${BACKEND_URL}/register`;

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ username, password }),
      });

      const data = await res.json();

      if (res.ok) {
        localStorage.setItem(TOKEN_KEY, data.token);
        setView("dashboard");
        fetchCameras();
      } else {
        setError(data.error || "Authentication failed");
      }
    } catch (err) {
      setError("Connection refused. Is backend running?");
    } finally {
      setLoading(false);
    }
  };

  const filteredCameras = useMemo(() => {
    if (!searchQuery.trim()) return cameras;
    const query = searchQuery.toLowerCase().trim();
    return cameras.filter(
      (c) =>
        c.name.toLowerCase().includes(query) ||
        (c.location && c.location.toLowerCase().includes(query)) ||
        c.rtsp_url.toLowerCase().includes(query),
    );
  }, [cameras, searchQuery]);

  const handleOpenDialog = () => {
    setEditingCamera(null);
    setCamName("");
    setCamRtsp("");
    setCamLocation("");
    setCamEnabled(true);
    setDialogError(null);
    setDialogOpen(true);
  };

  const handleOpenEditDialog = (camera: any) => {
    setEditingCamera(camera);
    setCamName(camera.name);
    setCamRtsp(camera.rtsp_url);
    setCamLocation(camera.location || "");
    setCamEnabled(camera.enabled);
    setDialogError(null);
    setDialogOpen(true);
  };

  const handleCloseDialog = () => {
    setDialogOpen(false);
    setEditingCamera(null);
    setDialogError(null);
  };

  const handleSaveCamera = async (e: React.FormEvent) => {
    e.preventDefault();
    setDialogLoading(true);
    setDialogError(null);

    const token = localStorage.getItem(TOKEN_KEY);
    const body = {
      name: camName,
      rtsp_url: camRtsp,
      location: camLocation || null,
      enabled: camEnabled,
    };

    const url = editingCamera
      ? `${BACKEND_URL}/api/cameras/${editingCamera.id}`
      : `${BACKEND_URL}/api/cameras`;
    const method = editingCamera ? "PUT" : "POST";

    try {
      const res = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });

      const data = await res.json();
      if (res.ok) {
        fetchCameras();
        handleCloseDialog();
      } else {
        setDialogError(data.error || "Operation failed");
      }
    } catch (err) {
      setDialogError("Network error. Failed to save camera.");
    } finally {
      setDialogLoading(false);
    }
  };

  const handleOpenMenu = (e: React.MouseEvent<HTMLElement>, camera: any) => {
    setMenuAnchorEl(e.currentTarget);
    setSelectedMenuCamera(camera);
  };

  const handleCloseMenu = () => {
    setMenuAnchorEl(null);
    setSelectedMenuCamera(null);
  };

  const handleMenuEdit = () => {
    if (selectedMenuCamera) {
      handleOpenEditDialog(selectedMenuCamera);
    }
    setMenuAnchorEl(null);
  };

  const handleMenuDeleteClick = () => {
    setDeleteError(null);
    setDeleteLoading(false);
    setDeleteDialogOpen(true);
    setMenuAnchorEl(null);
  };

  const handleDeleteCamera = async () => {
    if (!selectedMenuCamera) return;
    setDeleteLoading(true);
    setDeleteError(null);

    const token = localStorage.getItem(TOKEN_KEY);
    try {
      const res = await fetch(
        `${BACKEND_URL}/api/cameras/${selectedMenuCamera.id}`,
        {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      );

      if (res.ok) {
        setDeleteDialogOpen(false);
        fetchCameras();
      } else {
        const data = await res.json().catch(() => ({}));
        setDeleteError(data.error || "Failed to delete camera");
      }
    } catch (err) {
      setDeleteError("Network error. Failed to delete camera.");
    } finally {
      setDeleteLoading(false);
    }
  };

  const handleOpenAlertsDialog = (camera: any) => {
    setSelectedAlertCamera(camera);
    setAlertsList([]);
    setAlertsPage(1);
    setAlertsTotal(0);
    setAlertsFilterStart("");
    setAlertsFilterEnd("");
    setAlertsDialogOpen(true);
    fetchAlertsData(camera.id, 1, "", "");
  };

  const fetchAlertsData = async (
    camId: string,
    page: number,
    start: string,
    end: string,
  ) => {
    setAlertsLoading(true);
    try {
      const token = localStorage.getItem(TOKEN_KEY);
      let url = `${BACKEND_URL}/api/cameras/${camId}/alerts?page=${page}&limit=${alertsLimit}`;

      if (start) {
        url += `&start_time=${new Date(start).toISOString()}`;
      }
      if (end) {
        url += `&end_time=${new Date(end).toISOString()}`;
      }

      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await response.json();
      if (response.ok) {
        setAlertsList(data.alerts);
        setAlertsTotal(data.pagination.total);
      }
    } finally {
      setAlertsLoading(false);
    }
  };

  const handleApplyAlertFilters = () => {
    if (!selectedAlertCamera) return;
    setAlertsPage(1);
    fetchAlertsData(
      selectedAlertCamera.id,
      1,
      alertsFilterStart,
      alertsFilterEnd,
    );
  };

  const handleClearAlertFilters = () => {
    if (!selectedAlertCamera) return;
    setAlertsFilterStart("");
    setAlertsFilterEnd("");
    setAlertsPage(1);
    fetchAlertsData(selectedAlertCamera.id, 1, "", "");
  };

  const handleAlertPageChange = (newPage: number) => {
    if (!selectedAlertCamera) return;
    setAlertsPage(newPage);
    fetchAlertsData(
      selectedAlertCamera.id,
      newPage,
      alertsFilterStart,
      alertsFilterEnd,
    );
  };

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      {view === "dashboard" ? (
        <Box
          sx={{ display: "flex", flexDirection: "column", minHeight: "100vh" }}
        >
          <AppBar position="static" color="primary">
            <Toolbar>
              <Typography variant="h6" component="div" sx={{ flexGrow: 1 }}>
                Camera Surveillance
              </Typography>

              <Box sx={{ display: "flex", alignItems: "center" }}>
                {searchActive ? (
                  <Box
                    sx={{
                      display: "flex",
                      alignItems: "center",
                      bgcolor: "rgba(255, 255, 255, 0.15)",
                      borderRadius: 1,
                      px: 1,
                      mr: 2,
                    }}
                  >
                    <SearchIcon
                      sx={{ color: "inherit", mr: 1, fontSize: 20 }}
                    />
                    <InputBase
                      placeholder="Search cameras..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      autoFocus
                      sx={{
                        color: "inherit",
                        width: { xs: 120, sm: 200 },
                        fontSize: "0.9rem",
                      }}
                    />
                    <IconButton
                      color="inherit"
                      onClick={() => {
                        setSearchActive(false);
                        setSearchQuery("");
                      }}
                      size="small"
                    >
                      <CloseIcon fontSize="small" />
                    </IconButton>
                  </Box>
                ) : (
                  <Tooltip title="Search">
                    <IconButton
                      color="inherit"
                      onClick={() => setSearchActive(true)}
                      sx={{ mr: 2 }}
                    >
                      <SearchIcon />
                    </IconButton>
                  </Tooltip>
                )}

                <Tooltip title="Logout">
                  <IconButton onClick={handleLogout} sx={{ color: "#ff5252" }}>
                    <LogoutIcon />
                  </IconButton>
                </Tooltip>
              </Box>
            </Toolbar>
          </AppBar>

          <Container maxWidth="xl" sx={{ mt: 4, mb: 4, flexGrow: 1 }}>
            {cameras.length === 0 ? (
              <Box
                sx={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  height: "60vh",
                }}
              >
                <Typography color="text.secondary">
                  No cameras added yet. Click the "+" button in the bottom right
                  corner to add one.
                </Typography>
              </Box>
            ) : filteredCameras.length === 0 ? (
              <Box
                sx={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  height: "60vh",
                }}
              >
                <Typography color="text.secondary">
                  No cameras match your search query.
                </Typography>
              </Box>
            ) : (
              <Grid container spacing={3}>
                {filteredCameras.map((camera) => (
                  <Grid size={{ xs: 12, sm: 6, md: 4 }} key={camera.id}>
                    <CameraCard
                      camera={camera}
                      onOpenMenu={handleOpenMenu}
                      onOpenAlerts={handleOpenAlertsDialog}
                    />
                  </Grid>
                ))}
              </Grid>
            )}
          </Container>

          <Menu
            anchorEl={menuAnchorEl}
            open={Boolean(menuAnchorEl)}
            onClose={handleCloseMenu}
          >
            <MenuItem onClick={handleMenuEdit}>Edit</MenuItem>
            <MenuItem
              onClick={handleMenuDeleteClick}
              sx={{ color: "error.main" }}
            >
              Delete
            </MenuItem>
          </Menu>

          <Fab
            color="primary"
            aria-label="add"
            onClick={handleOpenDialog}
            sx={{ position: "fixed", bottom: 24, right: 24 }}
          >
            <AddIcon />
          </Fab>

          <Dialog
            open={dialogOpen}
            onClose={handleCloseDialog}
            fullWidth
            maxWidth="xs"
          >
            <DialogTitle>
              {editingCamera ? "Edit Camera" : "Add New Camera"}
            </DialogTitle>
            <Box component="form" onSubmit={handleSaveCamera}>
              <DialogContent>
                <TextField
                  label="Camera Name"
                  fullWidth
                  margin="normal"
                  value={camName}
                  onChange={(e) => setCamName(e.target.value)}
                  disabled={dialogLoading}
                  required
                />
                <TextField
                  label="RTSP URL"
                  fullWidth
                  margin="normal"
                  value={camRtsp}
                  onChange={(e) => setCamRtsp(e.target.value)}
                  disabled={dialogLoading}
                  required
                />
                <TextField
                  label="Location"
                  fullWidth
                  margin="normal"
                  value={camLocation}
                  onChange={(e) => setCamLocation(e.target.value)}
                  disabled={dialogLoading}
                />
                <FormControlLabel
                  control={
                    <Switch
                      checked={camEnabled}
                      onChange={(e) => setCamEnabled(e.target.checked)}
                      disabled={dialogLoading}
                      color="primary"
                    />
                  }
                  label="Enabled"
                  sx={{ mt: 1 }}
                />
                {dialogError && (
                  <Typography color="error" variant="body2" sx={{ mt: 2 }}>
                    {dialogError}
                  </Typography>
                )}
              </DialogContent>
              <DialogActions sx={{ px: 3, pb: 3 }}>
                <Button onClick={handleCloseDialog} disabled={dialogLoading}>
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="contained"
                  disabled={dialogLoading}
                  sx={{ minWidth: 80, height: 36 }}
                >
                  {dialogLoading ? (
                    <CircularProgress size={20} color="inherit" />
                  ) : editingCamera ? (
                    "Update"
                  ) : (
                    "Submit"
                  )}
                </Button>
              </DialogActions>
            </Box>
          </Dialog>

          <Dialog
            open={deleteDialogOpen}
            onClose={() => !deleteLoading && setDeleteDialogOpen(false)}
            fullWidth
            maxWidth="xs"
          >
            <DialogTitle>Confirm Delete</DialogTitle>
            <DialogContent>
              <DialogContentText>
                Are you sure you want to delete camera "
                {selectedMenuCamera?.name}"? This action cannot be undone.
              </DialogContentText>
              {deleteError && (
                <Typography color="error" variant="body2" sx={{ mt: 2 }}>
                  {deleteError}
                </Typography>
              )}
            </DialogContent>
            <DialogActions sx={{ px: 3, pb: 3 }}>
              <Button
                onClick={() => setDeleteDialogOpen(false)}
                disabled={deleteLoading}
              >
                Cancel
              </Button>
              <Button
                variant="contained"
                color="error"
                onClick={handleDeleteCamera}
                disabled={deleteLoading}
                sx={{ minWidth: 80, height: 36 }}
              >
                {deleteLoading ? (
                  <CircularProgress size={20} color="inherit" />
                ) : (
                  "Delete"
                )}
              </Button>
            </DialogActions>
          </Dialog>

          <Dialog
            open={alertsDialogOpen}
            onClose={() => setAlertsDialogOpen(false)}
            fullWidth
            maxWidth="sm"
          >
            <DialogTitle
              sx={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <span>Alerts History: {selectedAlertCamera?.name}</span>
              <IconButton
                onClick={() => setAlertsDialogOpen(false)}
                size="small"
              >
                <CloseIcon />
              </IconButton>
            </DialogTitle>
            <DialogContent dividers>
              <Box
                sx={{
                  display: "flex",
                  gap: 1.5,
                  mb: 3,
                  mt: 1,
                  flexWrap: "wrap",
                  alignItems: "center",
                }}
              >
                <TextField
                  label="From Date"
                  type="datetime-local"
                  size="small"
                  value={alertsFilterStart}
                  onChange={(e) => setAlertsFilterStart(e.target.value)}
                  slotProps={{ inputLabel: { shrink: true } }}
                  sx={{ width: 190 }}
                />
                <TextField
                  label="To Date"
                  type="datetime-local"
                  size="small"
                  value={alertsFilterEnd}
                  onChange={(e) => setAlertsFilterEnd(e.target.value)}
                  slotProps={{ inputLabel: { shrink: true } }}
                  sx={{ width: 190 }}
                />
                <Box sx={{ display: "flex", gap: 1 }}>
                  <Button
                    variant="contained"
                    size="small"
                    onClick={handleApplyAlertFilters}
                    sx={{ height: 38 }}
                  >
                    Filter
                  </Button>
                  <Button
                    variant="outlined"
                    size="small"
                    onClick={handleClearAlertFilters}
                    sx={{ height: 38 }}
                  >
                    Reset
                  </Button>
                </Box>
              </Box>

              {alertsLoading ? (
                <Box sx={{ display: "flex", justifyContent: "center", py: 6 }}>
                  <CircularProgress size={36} />
                </Box>
              ) : alertsList.length === 0 ? (
                <Typography
                  color="text.secondary"
                  align="center"
                  sx={{ py: 6 }}
                >
                  No alerts recorded matching this timeframe.
                </Typography>
              ) : (
                <Box>
                  <Box
                    sx={{ display: "flex", flexDirection: "column", gap: 1.5 }}
                  >
                    {alertsList.map((alert: any) => (
                      <Paper
                        key={alert.id}
                        variant="outlined"
                        sx={{
                          p: 1.5,
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                        }}
                      >
                        <Box>
                          <Typography
                            variant="body2"
                            color="error"
                            sx={{ fontWeight: "bold" }}
                          >
                            Person Detected
                          </Typography>
                          <Typography variant="caption" color="text.secondary">
                            Alert ID: #{alert.id}
                          </Typography>
                        </Box>
                        <Typography variant="body2" color="text.secondary">
                          {new Date(alert.created_at).toLocaleString()}
                        </Typography>
                      </Paper>
                    ))}
                  </Box>

                  <Box
                    sx={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      mt: 3,
                      pt: 2,
                      borderTop: "1px solid rgba(0,0,0,0.08)",
                    }}
                  >
                    <Typography variant="caption" color="text.secondary">
                      Total events: {alertsTotal}
                    </Typography>
                    <Box sx={{ display: "flex", gap: 1, alignItems: "center" }}>
                      <Button
                        size="small"
                        disabled={alertsPage <= 1}
                        onClick={() => handleAlertPageChange(alertsPage - 1)}
                      >
                        Prev
                      </Button>
                      <Typography variant="body2" sx={{ px: 1 }}>
                        Page {alertsPage} of{" "}
                        {Math.ceil(alertsTotal / alertsLimit) || 1}
                      </Typography>
                      <Button
                        size="small"
                        disabled={
                          alertsPage >= Math.ceil(alertsTotal / alertsLimit)
                        }
                        onClick={() => handleAlertPageChange(alertsPage + 1)}
                      >
                        Next
                      </Button>
                    </Box>
                  </Box>
                </Box>
              )}
            </DialogContent>
            <DialogActions>
              <Button
                onClick={() => setAlertsDialogOpen(false)}
                variant="contained"
                color="primary"
              >
                Done
              </Button>
            </DialogActions>
          </Dialog>
        </Box>
      ) : (
        <Container
          maxWidth="xs"
          sx={{
            height: "100vh",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Paper elevation={3} sx={{ p: 4, width: "100%" }}>
            <Typography variant="h5" align="center" gutterBottom>
              {view === "login" ? "Login" : "Register"}
            </Typography>

            <Box component="form" onSubmit={handleSubmit} sx={{ mt: 2 }}>
              <TextField
                label="Username"
                fullWidth
                margin="normal"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                disabled={loading}
                required
              />
              <TextField
                label="Password"
                type="password"
                fullWidth
                margin="normal"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={loading}
                required
              />

              <Button
                type="submit"
                fullWidth
                variant="contained"
                sx={{ mt: 3, mb: 2, height: 40 }}
                disabled={loading}
              >
                {loading ? (
                  <CircularProgress size={24} color="inherit" />
                ) : view === "login" ? (
                  "Login"
                ) : (
                  "Register"
                )}
              </Button>

              {error && (
                <Typography
                  color="error"
                  variant="body2"
                  align="center"
                  sx={{ mt: 1, mb: 1 }}
                >
                  {error}
                </Typography>
              )}

              <Box sx={{ textAlign: "center", mt: 2 }}>
                {view === "login" ? (
                  <Button
                    variant="text"
                    size="small"
                    onClick={() => {
                      setView("register");
                      setError(null);
                      setUsername("");
                      setPassword("");
                    }}
                    disabled={loading}
                  >
                    Register
                  </Button>
                ) : (
                  <Button
                    variant="text"
                    size="small"
                    onClick={() => {
                      setView("login");
                      setError(null);
                      setUsername("");
                      setPassword("");
                    }}
                    disabled={loading}
                  >
                    Login
                  </Button>
                )}
              </Box>
            </Box>
          </Paper>
        </Container>
      )}
    </ThemeProvider>
  );
}
