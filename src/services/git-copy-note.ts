import { trFor } from "../i18n/index.js";

/** Manager stashes edits in a git copy before it pulls, and moves commits it can't fast-forward to a
 *  branch of their own. It says so only in its console, so the bridge can't know whether it did. */
export function gitCopyNote(locale = "en"): string {
  return trFor(
    locale,
    "say.panel_heal.git_copy",
    "This panel's folder is a git copy. If you had changed its files, ComfyUI Manager may have set your changes aside. If they are missing from the folder, look at `git stash list`, at branches whose names start with `backup_`, and at `git reflog`.",
  );
}
