using System.Diagnostics;
using System.Formats.Tar;
using System.Security.Cryptography;
using System.Text.Json;

namespace CqrPa.Shell;

/// <summary>
/// Moves a Node.js runtime staged by a core update into <c>runtime\node</c>.
/// Every installed updater refuses to write under <c>runtime\</c> (protected root), so a
/// delta ships the pinned Node in <c>bin\node-update</c> (node.exe + top-level files +
/// npm as <c>node_modules.tar</c>) and the shell swaps it in before it starts node.
/// The new folder is built and its node.exe is run first; only then is the current
/// <c>runtime\node</c> renamed away, and it is put back if the final rename fails.
/// Any failure keeps the current runtime and the app starts as before.
/// </summary>
internal static class NodeRuntimeUpdate
{
    internal const string CommandLineFlag = "--apply-node-update";
    private const int MaxAttemptsPerVersion = 3;

    internal enum Outcome
    {
        NoStagedRuntime,
        NotNeeded,
        Swapped,
        Failed,
        GaveUp,
    }

    public static Outcome TryApply(string root)
    {
        var staged = Path.Combine(root, "bin", "node-update");
        var nodeDir = Path.Combine(root, "runtime", "node");
        var nextDir = Path.Combine(root, "runtime", "node.next");
        var prevDir = Path.Combine(root, "runtime", "node.prev");
        if (!Directory.Exists(staged))
        {
            // Windows lets a folder be renamed while a node.exe inside still runs, so an
            // old node (e.g. an orphaned child) can keep runtime\node.prev busy for a while.
            if (Directory.Exists(prevDir) || Directory.Exists(nextDir))
            {
                DeleteDirectory(nextDir);
                DeleteDirectory(prevDir);
            }
            return Outcome.NoStagedRuntime;
        }
        string? pin = null;
        string? stagedVersion = null;
        string? installedVersion = null;
        var countsAsAttempt = true;
        try
        {
            pin = ReadPinnedVersion(root);
            stagedVersion = ProductVersion(Path.Combine(staged, "node.exe"));
            installedVersion = ProductVersion(Path.Combine(nodeDir, "node.exe"));
            // Same version but npm missing (e.g. a copy made with node.exe only): reinstall
            // from the staged copy so the optional-feature installers that need npm work again.
            var npmPresent = NpmPresent(nodeDir);
            // Never downgrade or install a copy that does not match this release's pin.
            if (pin is null || stagedVersion != pin || (installedVersion == pin && npmPresent))
            {
                ShellStartupLog.Write(
                    $"node_update: not needed installed={installedVersion ?? "-"} staged={stagedVersion ?? "-"} pin={pin ?? "-"}; removing the staged copy");
                CleanupAfter(root, staged, nextDir, prevDir);
                return Outcome.NotNeeded;
            }
            if (installedVersion == pin)
                ShellStartupLog.Write($"node_update: runtime\\node {pin} has no npm; reinstalling it from the staged copy");

            var state = ReadState(root);
            var attempts = state.Version == stagedVersion ? state.Attempts : 0;
            if (attempts >= MaxAttemptsPerVersion)
            {
                ShellStartupLog.Write(
                    $"node_update: gave up after {attempts} failed attempts for {stagedVersion}; keeping {installedVersion ?? "-"} (reinstall from the latest install ZIP to switch)");
                return Outcome.GaveUp;
            }

            var watch = Stopwatch.StartNew();
            DeleteDirectory(nextDir);
            BuildNext(staged, nextDir);
            var probed = ProbeVersion(Path.Combine(nextDir, "node.exe"));
            if (probed != pin)
                throw new InvalidDataException($"new node.exe reports '{probed}', expected {pin}");

            // From here a failure is a file lock (a node from this install still running);
            // it is retried on the next launch without counting as a failed attempt.
            countsAsAttempt = false;
            DeleteDirectory(prevDir);
            var hadCurrent = Directory.Exists(nodeDir);
            if (hadCurrent) Directory.Move(nodeDir, prevDir);
            try
            {
                Directory.Move(nextDir, nodeDir);
            }
            catch
            {
                if (hadCurrent) Directory.Move(prevDir, nodeDir);
                throw;
            }
            ShellStartupLog.Write(
                $"node_update: runtime\\node {installedVersion ?? "-"} -> {pin} in {watch.ElapsedMilliseconds}ms");
            CleanupAfter(root, staged, nextDir, prevDir);
            return Outcome.Swapped;
        }
        catch (Exception error)
        {
            ShellStartupLog.WriteException(
                $"node_update: failed installed={installedVersion ?? "-"} staged={stagedVersion ?? "-"} pin={pin ?? "-"}; keeping the current runtime",
                error);
            DeleteDirectory(nextDir);
            if (countsAsAttempt && stagedVersion is not null)
            {
                var state = ReadState(root);
                var attempts = state.Version == stagedVersion ? state.Attempts : 0;
                WriteState(root, stagedVersion, attempts + 1, error.Message);
            }
            return Outcome.Failed;
        }
    }

    private static void BuildNext(string staged, string nextDir)
    {
        Directory.CreateDirectory(nextDir);
        foreach (var file in Directory.EnumerateFiles(staged))
        {
            var name = Path.GetFileName(file);
            if (name.Equals("node_modules.tar", StringComparison.OrdinalIgnoreCase)
                || name.Equals("node_modules.tar.json", StringComparison.OrdinalIgnoreCase))
                continue;
            File.Copy(file, Path.Combine(nextDir, name));
        }

        var tar = Path.Combine(staged, "node_modules.tar");
        using var manifest = JsonDocument.Parse(File.ReadAllBytes(tar + ".json"));
        var expectedSha = manifest.RootElement.GetProperty("sha256").GetString() ?? string.Empty;
        var expectedFiles = manifest.RootElement.GetProperty("files").GetInt32();
        string actualSha;
        using (var stream = File.OpenRead(tar))
            actualSha = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
        if (!string.Equals(actualSha, expectedSha, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException($"node_modules.tar hash mismatch (expected {expectedSha}, got {actualSha})");

        var modules = Path.Combine(nextDir, "node_modules");
        Directory.CreateDirectory(modules);
        TarFile.ExtractToDirectory(tar, modules, overwriteFiles: false);
        var count = Directory.EnumerateFiles(modules, "*", SearchOption.AllDirectories).Count();
        if (count != expectedFiles)
            throw new InvalidDataException($"node_modules.tar file count mismatch (expected {expectedFiles}, got {count})");
    }

    private static string ProbeVersion(string nodeExe)
    {
        var start = new ProcessStartInfo
        {
            FileName = nodeExe,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        start.ArgumentList.Add("-p");
        start.ArgumentList.Add("process.versions.node");
        using var process = Process.Start(start)
            ?? throw new InvalidOperationException("new node.exe could not be started");
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        if (!process.WaitForExit(30_000))
        {
            try { process.Kill(entireProcessTree: true); } catch { /* already gone */ }
            throw new TimeoutException("new node.exe did not answer within 30s");
        }
        if (process.ExitCode != 0)
            throw new InvalidOperationException($"new node.exe exited {process.ExitCode}: {error.Result.Trim()}");
        return output.Result.Trim();
    }

    private static string? ReadPinnedVersion(string root)
    {
        var path = Path.Combine(root, "core", "config", "defaults", "optional-runtimes.json");
        using var document = JsonDocument.Parse(File.ReadAllBytes(path));
        return document.RootElement.TryGetProperty("node", out var node)
            && node.TryGetProperty("pin", out var pin)
            && pin.TryGetProperty("version", out var version)
            ? version.GetString()
            : null;
    }

    private static string? ProductVersion(string exe)
    {
        if (!File.Exists(exe)) return null;
        var version = FileVersionInfo.GetVersionInfo(exe).ProductVersion?.Trim();
        return string.IsNullOrWhiteSpace(version) ? null : version.TrimStart('v');
    }

    private static bool NpmPresent(string nodeDir) =>
        File.Exists(Path.Combine(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"));

    private static string StatePath(string root) =>
        Path.Combine(root, "data", "runtime", "node-update-state.json");

    private static (string? Version, int Attempts) ReadState(string root)
    {
        try
        {
            using var document = JsonDocument.Parse(File.ReadAllBytes(StatePath(root)));
            var body = document.RootElement;
            return (
                body.TryGetProperty("version", out var version) ? version.GetString() : null,
                body.TryGetProperty("attempts", out var attempts) && attempts.TryGetInt32(out var parsed) ? parsed : 0);
        }
        catch
        {
            return (null, 0);
        }
    }

    private static void WriteState(string root, string version, int attempts, string? lastError)
    {
        try
        {
            var path = StatePath(root);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, JsonSerializer.Serialize(new
            {
                version,
                attempts,
                last_error = lastError,
                updated_at = DateTimeOffset.UtcNow,
            }));
        }
        catch
        {
            // The attempt cap is best effort.
        }
    }

    private static void CleanupAfter(string root, string staged, string nextDir, string prevDir)
    {
        DeleteDirectory(nextDir);
        DeleteDirectory(prevDir);
        DeleteDirectory(staged);
        try { File.Delete(StatePath(root)); } catch { /* best effort */ }
    }

    private static void DeleteDirectory(string path)
    {
        try
        {
            if (!Directory.Exists(path)) return;
            foreach (var file in Directory.EnumerateFiles(path, "*", SearchOption.AllDirectories))
            {
                var attributes = File.GetAttributes(file);
                if ((attributes & FileAttributes.ReadOnly) != 0)
                    File.SetAttributes(file, attributes & ~FileAttributes.ReadOnly);
            }
            Directory.Delete(path, recursive: true);
        }
        catch (Exception error)
        {
            ShellStartupLog.Write($"node_update: could not remove {path}: {error.Message}");
        }
    }
}
