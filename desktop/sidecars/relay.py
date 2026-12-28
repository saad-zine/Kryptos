"""PyInstaller entry point for the Kryptos Local BYOK relay sidecar (port 8124)."""

from anonymizer.desktop import run_relay

if __name__ == "__main__":
    run_relay()
