const path = require("node:path");
const { redact } = require("./transport");

function publicationStatus(report) {
  if (report.dryRun) return "unknown";
  const { files, selectedParentID } = report;
  if (report.failed || !files.length || !files.every((file) => file.state === "accepted"))
    return "unknown";
  const heldMain = selectedParentID === null &&
    files[0].metadata?.isMarkedForManualRelease === true;
  const heldFiles = files.every(
    (file) => file.metadata?.isMarkedForManualRelease === true,
  );
  return heldMain || heldFiles ? "held" : "unknown";
}

function nextAction(report) {
  const uncertain = report.reconciliation ? [report.reconciliation] : report.files.filter(
    (file) => ["uploading", "uncertain"].includes(file.state),
  );
  if (uncertain.length) {
    const names = uncertain.map((file) =>
      `${path.basename(file.path)}${file.id ? ` (ID ${file.id})` : ""}`,
    ).join(", ");
    return `Reconcile ${names} in the CurseForge dashboard before ${report.receiptPath ? "resuming the saved receipt" : "retrying the upload"}.`;
  }
  if (report.files.some((file) => file.state === "unknown"))
    return "Fix the reported error and validate the saved receipt in the CurseForge dashboard before resuming.";
  if (!report.files.length || report.files.some((file) => file.state === "not attempted"))
    return "Fix the reported input error before rerunning the action.";
  if (!report.files.every((file) => file.state === "accepted"))
    return report.receiptPath
      ? "Fix the reported error, then resume only missing files using the saved receipt."
      : "Fix the reported error before retrying the upload.";
  if (report.failed && report.receiptPath)
    return "Reconcile the saved receipt with the accepted file IDs in the CurseForge dashboard before resuming.";
  return publicationStatus(report) === "held"
    ? "Check every selected file's approval in the CurseForge dashboard, release the held files only after the complete set is approved, then verify every selected file is public."
    : "Verify approval and publication of every selected file in the CurseForge dashboard.";
}

function renderPreview(report, escape) {
  const heading = `<h3>CurseForge dry run ${report.failed ? "failed" : "passed"}</h3><p>No files uploaded. No receipts written.</p>`;
  if (report.failed) return heading + `<p>${escape(report.error)}</p>`;
  const rows = report.files.map((file) => {
    const role = file.parent === null ? "Main" : `Attachment to ${file.parent}`;
    const hold = file.hold === undefined ? "Default" : String(file.hold);
    const cells = [path.basename(file.path), file.size, file.sha256, role, file.release,
      hold, file.state === "accepted" ? "Skip (accepted)" : "Would upload"];
    return "<tr>" + cells.map((cell) => `<td>${escape(cell)}</td>`).join("") + "</tr>";
  });
  const versions = report.versions.join(", ") || (report.files[0].parent ? "Inherited" : "None selected");
  const check = report.project;
  const coverage = check
    ? `Public project: ${escape(check.slug)}. Author ID: ${escape(check.member || "not checked")}. Parent: ${escape(check.parent || "no lookup needed")}. Relations matched: ${check.relations}. Public files compared: ${check.checked}.`
    : "Public project, parent, relation and file history checks disabled.";
  return heading +
    `<p>Local content checked for duplicates. Archives inspected: ${report.archives}. ${coverage}</p>` +
    `<p>Project ${escape(report.projectID)}. Live version IDs: ${escape(versions)}.</p>` +
    "<table><tr><th>File</th><th>Bytes</th><th>SHA-256</th><th>Role</th><th>Release</th><th>Manual hold</th><th>Plan</th></tr>" +
    rows.join("") + "</table>" +
    "<p>Unverified: ownership, project permissions, final parent eligibility, private or global duplicates, server inspection, moderation and upload acceptance.</p>";
}

function renderSummary(report, token, key) {
  // Actions' summary helpers accept raw HTML; escape every user-controlled value.
  const escape = (value) => redact(redact(value, token), key)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
  if (report.dryRun) return renderPreview(report, escape);
  const status = publicationStatus(report);
  const rows = report.files.map((file) => {
    const publication = file.state === "accepted" &&
      file.metadata?.isMarkedForManualRelease === true
      ? "held (requested)" : "unknown";
    const cells = [path.basename(file.path), file.id || "unknown", file.state,
      "unknown", publication].map((value) => `<td>${escape(value)}</td>`);
    return `<tr>${cells.join("")}</tr>`;
  });
  let summary = `<h3>CurseForge upload</h3>\n<p>Publication status: ${status}. Approval and public visibility are unverified; a hold reflects the requested upload policy.</p>\n`;
  summary += "<table><tr><th>File</th><th>ID</th><th>Upload</th><th>Moderation</th><th>Publication</th></tr>" + rows.join("") + "</table>\n";
  if (report.selectedParentID)
    summary += `<p>Existing parent ID: ${escape(report.selectedParentID)}. Its visibility is unverified; adding attachments cannot guarantee that the parent stays private.</p>\n`;
  if (report.receiptPath)
    summary += `<p>Receipt: <code>${escape(report.receiptPath)}</code></p>\n`;
  return summary + `<p>Next action: ${escape(nextAction(report))}</p>\n`;
}

module.exports = { publicationStatus, renderSummary };
