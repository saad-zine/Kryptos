// Download metadata for Kryptos Local (the desktop app).
//
// Installers are published as GitHub Release assets on the public repo; the
// workflow uploads stable asset names so these links always point at the
// newest version. The desktop build (see /desktop) bundles the UI, the Python
// sidecars and a first-run model download.

export type DesktopOS = "windows" | "macos" | "linux";

export const DESKTOP_VERSION = "1.0.0";
export const GITHUB_REPO = "https://github.com/saad-zine/Kryptos";
export const RELEASES_LATEST = `${GITHUB_REPO}/releases/latest`;
export const RELEASES_PAGE = `${GITHUB_REPO}/releases`;

export type DownloadAsset = {
  os: DesktopOS;
  label: string;
  /** Stable release asset filename. */
  file: string;
  /** Direct download; falls back gracefully because GitHub 404s show the release page suggestion. */
  href: string;
  requirement: string;
};

export const DOWNLOADS: Record<DesktopOS, DownloadAsset> = {
  windows: {
    os: "windows",
    label: "Download for Windows",
    file: "Kryptos-Setup.exe",
    href: `${GITHUB_REPO}/releases/latest/download/Kryptos-Setup.exe`,
    requirement: "Windows 10/11 · 64-bit · WebView2 (included in Windows 11)",
  },
  macos: {
    os: "macos",
    label: "Download for macOS",
    file: "Kryptos.dmg",
    href: `${GITHUB_REPO}/releases/latest/download/Kryptos.dmg`,
    requirement: "macOS 12+ · Apple silicon (M1 or newer)",
  },
  linux: {
    os: "linux",
    label: "Download for Linux",
    file: "Kryptos.AppImage",
    href: `${GITHUB_REPO}/releases/latest/download/Kryptos.AppImage`,
    requirement: "Linux x86_64 · AppImage (chmod +x and run; FUSE 2 required)",
  },
};

export const DOWNLOAD_LIST: DownloadAsset[] = [DOWNLOADS.windows, DOWNLOADS.macos, DOWNLOADS.linux];

/**
 * Best-effort OS guess from a user-agent string. Used only to sort the
 * download buttons; every platform is always shown so a wrong guess never
 * blocks anyone.
 */
export function detectOS(userAgent: string): DesktopOS | "unknown" {
  const ua = userAgent || "";
  if (/Windows NT|Win64|WOW64/i.test(ua)) return "windows";
  if (/Macintosh|Mac OS X/i.test(ua)) return "macos";
  if (/Linux|X11/i.test(ua) && !/Android/i.test(ua)) return "linux";
  return "unknown";
}

export function downloadFor(os: DesktopOS): DownloadAsset {
  return DOWNLOADS[os];
}

/** Always returns the full list, with the visitor's likely OS first. */
export function orderedDownloads(os: DesktopOS | "unknown"): DownloadAsset[] {
  if (os === "unknown") return DOWNLOAD_LIST;
  return [DOWNLOADS[os], ...DOWNLOAD_LIST.filter((item) => item.os !== os)];
}

/** First launch downloads the on-device models (~3.1 GB) with resume + checksum. */
export const MODEL_DOWNLOAD_NOTE =
  "First launch downloads the on-device models (~3.1 GB) once, with resume and checksum. After that the app runs entirely on this machine.";
