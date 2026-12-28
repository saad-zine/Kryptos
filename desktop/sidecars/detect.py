"""PyInstaller entry point for the Kryptos Local detector sidecar (port 8123)."""

from anonymizer.desktop import run_detect

if __name__ == "__main__":
    run_detect()
