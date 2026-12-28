"""PyInstaller entry point for the Kryptos Local imaging sidecar (port 8765)."""

from anonymizer.desktop import run_imaging

if __name__ == "__main__":
    run_imaging()
