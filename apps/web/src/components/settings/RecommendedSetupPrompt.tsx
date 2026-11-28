import { useState } from "react";
import { T, useGT } from "gt-react";

import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";

import { m as resolveMessage } from "~/i18n/messages";
import { isElectron } from "../../env";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

const SEEN_KEY = "t3.recommendedSetup.v1";

const readSeen = (): boolean => {
  try {
    return window.localStorage.getItem(SEEN_KEY) !== null;
  } catch {
    return true;
  }
};
const writeSeen = (value: string) => {
  try {
    window.localStorage.setItem(SEEN_KEY, value);
  } catch {
    /* A blocked store only means the question may be asked again. */
  }
};

/** Runs "apply" or "restore" on one environment and reports the plain-language notes. */
export function useClaudeSetup(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const run = useAtomCommand(serverEnvironment.applyClaudeSetup, { reportFailure: false });
  const [busy, setBusy] = useState(false);

  const execute = async (action: "apply" | "restore"): Promise<boolean> => {
    if (environmentId === null || busy) return false;
    setBusy(true);
    const result = await run({ environmentId, input: { action } });
    setBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt("Could not change your plugin setup"),
          description:
            failure instanceof Error
              ? (thrownErrorMessage(failure, resolveMessage) ?? failure.message)
              : gt("The change was not applied."),
        });
      }
      return false;
    }
    toastManager.add({
      type: "info",
      title: action === "apply" ? gt("Recommended setup applied") : gt("Your setup is restored"),
      description: result.value.notes.join(" "),
    });
    return true;
  };
  return { busy, execute };
}

/**
 * Asked once, on first launch of the desktop app (the web and phone clients never ask). Nothing changes until the user says yes, and "Restore my setup"
 * (Settings, Plugins) puts every earlier plugin and MCP server back.
 */
export function RecommendedSetupPrompt() {
  const environmentId = usePrimaryEnvironmentId();
  const { busy, execute } = useClaudeSetup(environmentId);
  const [open, setOpen] = useState(() => isElectron && !readSeen());
  if (environmentId === null) return null;

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) {
          writeSeen("dismissed");
          setOpen(false);
        }
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Use the recommended Claude Code setup?</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              This installs Ponytail, Frontend Design, ffmpeg-skill, context-engineering, caveman,
              Context7 and Playwright, and adds Craft Anything, UI UX Pro Max and Rea switched off.
              It switches off your other Claude Code plugins and MCP servers. Nothing is deleted,
              and Settings, Plugins, Restore my setup brings every one of them back.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" disabled={busy} />}>
            <T>Keep my setup</T>
          </AlertDialogClose>
          <Button
            variant="default"
            disabled={busy}
            onClick={() => {
              void execute("apply").then((done) => {
                if (done) {
                  writeSeen("applied");
                  setOpen(false);
                }
              });
            }}
          >
            <T>Use recommended setup</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
