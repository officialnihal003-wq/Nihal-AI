const baseUrl = String(process.env.NIHAL_AI_BASE_URL || "").replace(/\\/$/, "");
const token = String(process.env.DAILY_REPORT_TOKEN || "");

if (!baseUrl || !token) {
  console.error("Missing NIHAL_AI_BASE_URL or DAILY_REPORT_TOKEN.");
  process.exit(1);
}

async function main() {
  const response = await fetch(baseUrl + "/api/admin-daily-report", {
    method: "POST",
    headers: { "x-report-token": token, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(45000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    throw new Error("Daily report request failed (HTTP " + response.status + ").");
  }
  console.log("Daily report sent for " + result.reportDate + "; analytics rows: " + result.eventRows);
}

main().catch(error => {
  console.error(error.message || "Daily report failed.");
  process.exit(1);
});
