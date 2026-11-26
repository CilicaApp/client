/**
 * Report this link: why (spam, harassment, something illegal, malware, something else), what to
 * add, and, only when ticked, the link's key so whoever runs the server can open the note to look.
 */
import { useState } from "react";
import type { ReportReason } from "@/ipc/web/server/client";
import {
  Button,
  Checkbox,
  DialogActions,
  DialogClose,
  DialogDescription,
  DialogRoot,
  DialogSurface,
  DialogTitle,
  FormField,
  Notice,
  SelectMenu,
  TextArea,
} from "@/ui";

const REASONS: { value: ReportReason; label: string }[] = [
  { value: "spam", label: "Spam" },
  { value: "harassment", label: "Harassment" },
  { value: "illegal", label: "Something illegal" },
  { value: "malware", label: "Malware or phishing" },
  { value: "other", label: "Something else" },
];

export function ReportDialog({
  open,
  onOpenChange,
  onReport,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReport: (reason: ReportReason, details: string, includeKey: boolean) => Promise<void>;
}) {
  const [reason, setReason] = useState<ReportReason>("spam");
  const [details, setDetails] = useState("");
  const [includeKey, setIncludeKey] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const reset = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      setSent(false);
      setProblem(null);
      setDetails("");
      setIncludeKey(false);
    }
  };

  const send = async () => {
    setSending(true);
    setProblem(null);
    try {
      await onReport(reason, details, includeKey);
      setSent(true);
    } catch (error) {
      setProblem(
        error instanceof Error
          ? error.message
          : "The report didn't go through. Check your connection and try again.",
      );
    } finally {
      setSending(false);
    }
  };

  return (
    <DialogRoot open={open} onOpenChange={reset}>
      <DialogSurface>
        <DialogTitle>{sent ? "Report sent" : "Report this link"}</DialogTitle>
        {sent ? (
          <>
            <DialogDescription>
              Thanks. Whoever runs this server will look into it.
            </DialogDescription>
            <DialogActions>
              <DialogClose asChild>
                <Button variant="primary">Done</Button>
              </DialogClose>
            </DialogActions>
          </>
        ) : (
          <>
            <DialogDescription>
              Tell whoever runs this server what's wrong with this note. The person who shared it
              isn't told who reported it.
            </DialogDescription>
            <FormField label="Reason">
              <SelectMenu
                label="Reason"
                value={reason}
                options={REASONS}
                onChange={setReason}
                align="start"
              />
            </FormField>
            <FormField label="Details" htmlFor="report-details" hint="Optional.">
              <TextArea
                id="report-details"
                rows={3}
                maxLength={4000}
                value={details}
                onChange={(event) => setDetails(event.target.value)}
              />
            </FormField>
            <Checkbox
              checked={includeKey}
              onCheckedChange={setIncludeKey}
              label="Include the link's key so whoever runs the server can open the note"
            />
            {problem && <Notice tone="warning">{problem}</Notice>}
            <DialogActions>
              <DialogClose asChild>
                <Button variant="secondary">Cancel</Button>
              </DialogClose>
              <Button variant="primary" loading={sending} onClick={() => void send()}>
                Send report
              </Button>
            </DialogActions>
          </>
        )}
      </DialogSurface>
    </DialogRoot>
  );
}
