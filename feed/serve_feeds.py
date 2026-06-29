#!/usr/bin/env python3
import os
import sys
import subprocess
import urllib.request
import tarfile
import time
import signal

MEDIAMTX_VERSION = "v1.9.0"
MEDIAMTX_URL = f"https://github.com/bluenviron/mediamtx/releases/download/{MEDIAMTX_VERSION}/mediamtx_{MEDIAMTX_VERSION}_linux_amd64.tar.gz"

processes = []

def cleanup(sig=None, frame=None):
    for p in processes:
        try:
            p.terminate()
            p.wait(timeout=2)
        except Exception:
            pass
    sys.exit(0)

signal.signal(signal.SIGINT, cleanup)
signal.signal(signal.SIGTERM, cleanup)

def main():
    feed_dir = os.path.dirname(os.path.abspath(__file__))
    os.chdir(feed_dir)

    mediamtx_bin = "./mediamtx"
    mediamtx_config = "./mediamtx.yml"
    
    if not os.path.exists(mediamtx_config):
        with open(mediamtx_config, "w") as f:
            f.write("paths:\n  all:\n")

    if not os.path.exists(mediamtx_bin):
        archive_path = "mediamtx.tar.gz"
        try:
            urllib.request.urlretrieve(MEDIAMTX_URL, archive_path)
            with tarfile.open(archive_path, "r:gz") as tar:
                tar.extract("mediamtx")
                try:
                    tar.extract("mediamtx.yml")
                except Exception:
                    pass
            os.remove(archive_path)
            os.chmod(mediamtx_bin, 0o755)
        except Exception as e:
            print(e)
            sys.exit(1)

    try:
        mtx_process = subprocess.Popen(
            [mediamtx_bin],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL
        )
        processes.append(mtx_process)
    except Exception as e:
        print(e)
        sys.exit(1)

    time.sleep(2)

    videos = ["feed_1.mp4", "feed_2.mp4", "feed_3.mp4"]
    for i, video in enumerate(videos, start=1):
        if not os.path.exists(video):
            continue
        
        rtsp_url = f"rtsp://localhost:8554/feed{i}"

        cmd = [
            "ffmpeg",
            "-re",
            "-stream_loop", "-1",
            "-i", video,
            "-c:v", "libx264",
            "-preset", "ultrafast",
            "-tune", "zerolatency",
            "-profile:v", "baseline",
            "-g", "25",
            "-pix_fmt", "yuv420p",
            "-an",
            "-f", "rtsp",
            "-rtsp_transport", "tcp",
            rtsp_url
        ]

        try:
            log_file = open(f"ffmpeg_{i}.log", "w")
            p = subprocess.Popen(
                cmd,
                stdout=log_file,
                stderr=log_file
            )
            processes.append(p)
        except Exception as e:
            print(e)

    time.sleep(2)
    for idx, p in enumerate(processes[1:], start=1):
        if p.poll() is not None:
            try:
                with open(f"ffmpeg_{idx}.log", "r") as f:
                    print(f.read())
            except Exception as read_err:
                print(read_err)

    while True:
        time.sleep(1)
        if mtx_process.poll() is not None:
            cleanup()

if __name__ == "__main__":
    main()
