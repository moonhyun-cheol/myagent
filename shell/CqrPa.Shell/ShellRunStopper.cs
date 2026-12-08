using System.Net.Http;
using System.Text;
using System.Text.Json;

namespace CqrPa.Shell;

/// <summary>
/// App exit (redesign step 5): ask the core how many chat runs are live and stop them like the
/// stop button before the core process is ended, so each run keeps a stopped record and can be
/// continued later with 「이어서」. Every call is best effort: an unreachable core counts as idle.
/// </summary>
internal static class ShellRunStopper
{
    /// <summary>User confirmed the exit prompt: wait this long for runs to stop.</summary>
    internal const int ConfirmedWaitMs = 10_000;

    /// <summary>Windows logoff/shutdown or update exit: no prompt possible.</summary>
    internal const int UnattendedWaitMs = 3_000;

    private static readonly TimeSpan QueryTimeout = TimeSpan.FromSeconds(2);

    /// <summary>Live runs: total and how many of them are scheduled (automation) runs.</summary>
    internal readonly record struct ActiveRunCount(int Total, int Automation);

    internal static async Task<int> CountActiveRunsAsync(int port) => (await CountActiveRunsDetailAsync(port).ConfigureAwait(false)).Total;

    internal static async Task<ActiveRunCount> CountActiveRunsDetailAsync(int port)
    {
        try
        {
            using var http = new HttpClient { Timeout = QueryTimeout };
            using var response = await http.GetAsync($"http://127.0.0.1:{port}/system/runs/active").ConfigureAwait(false);
            if (!response.IsSuccessStatusCode) return default;
            using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync().ConfigureAwait(false));
            var total = doc.RootElement.TryGetProperty("count", out var count) && count.TryGetInt32(out var n) ? n : 0;
            var automation = doc.RootElement.TryGetProperty("kinds", out var kinds)
                && kinds.ValueKind == JsonValueKind.Object
                && kinds.TryGetProperty("automation", out var auto)
                && auto.TryGetInt32(out var a) ? a : 0;
            return new ActiveRunCount(total, Math.Min(automation, total));
        }
        catch
        {
            return default;
        }
    }

    /// <summary>Returns the number of runs that did not confirm the stop in time (0 on error).</summary>
    internal static async Task<int> StopAllAsync(int port, int waitMs)
    {
        try
        {
            using var http = new HttpClient { Timeout = TimeSpan.FromMilliseconds(waitMs + 2_000) };
            using var body = new StringContent(JsonSerializer.Serialize(new { wait_ms = waitMs }), Encoding.UTF8, "application/json");
            using var response = await http.PostAsync($"http://127.0.0.1:{port}/system/runs/stop-all", body).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode) return 0;
            using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync().ConfigureAwait(false));
            return doc.RootElement.TryGetProperty("unconfirmed", out var unconfirmed) && unconfirmed.ValueKind == JsonValueKind.Array
                ? unconfirmed.GetArrayLength()
                : 0;
        }
        catch
        {
            return 0;
        }
    }

    /// <summary>Exit path that cannot await (Application.OnExit). Bounded by waitMs + 2.5 s.</summary>
    internal static void StopAllBlocking(int port, int waitMs)
    {
        try
        {
            var task = Task.Run(async () =>
            {
                if (await CountActiveRunsAsync(port).ConfigureAwait(false) <= 0) return;
                var unconfirmed = await StopAllAsync(port, waitMs).ConfigureAwait(false);
                ShellStartupLog.Write($"exit: stopped chat runs (unconfirmed={unconfirmed})");
            });
            task.Wait(TimeSpan.FromMilliseconds(waitMs + 2_500));
        }
        catch
        {
            /* exit continues */
        }
    }
}
