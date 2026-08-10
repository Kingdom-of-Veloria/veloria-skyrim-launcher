import { win32 } from "@skyrim-platform/skyrim-platform";

/** Opens only a caller-supplied public approval URL in the system browser. */
export function openPublicApprovalPage(url: string): void {
  win32.loadUrl(url);
}
