/**
 * Safe cross-platform browser launcher using `execFile` (zero shell interpolation).
 * Restricts targets strictly to local `http://127.0.0.1:<port>/...` URLs.
 */
import { execFile } from "node:child_process";

export type BrowserOpener = (url: string) => Promise<boolean>;

export async function openLocalBrowser(url: string): Promise<boolean> {
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(url)) return false;
  return new Promise<boolean>((resolve) => {
    let cmd: string;
    let args: string[];
    if (process.platform === "darwin") {
      cmd = "open";
      args = [url];
    } else if (process.platform === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    } else {
      cmd = "xdg-open";
      args = [url];
    }
    execFile(cmd, args, { timeout: 5_000 }, (err) => {
      resolve(!err);
    });
  });
}
