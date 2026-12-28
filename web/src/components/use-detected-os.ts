import { useEffect, useState } from "react";
import { detectOS, type DesktopOS } from "@/lib/downloads";

/** Client-only OS guess so SSR and first paint stay deterministic. */
export function useDetectedOS(): DesktopOS | "unknown" {
  const [os, setOs] = useState<DesktopOS | "unknown">("unknown");
  useEffect(() => {
    setOs(detectOS(window.navigator.userAgent));
  }, []);
  return os;
}
