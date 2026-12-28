using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace TokenTrackerWin;

internal static class SignedWindowsUpdate
{
    internal const string InstallerName = "TokenTracker-Setup.exe";
    internal const string ManifestName = "windows-update.json";
    internal const string SignatureContext = "TokenTrackerPlus/windows-update/v1\0";
    private const long MaxInstallerSize = 256 * 1024 * 1024;
    private const int MaxManifestSize = 16 * 1024;
    private static readonly HttpClient DownloadClient = new(new HttpClientHandler { AllowAutoRedirect = false })
    {
        Timeout = TimeSpan.FromMinutes(3),
    };

    internal sealed record Manifest(string Version, long Size, string Sha256);

    internal static string? PublicKey { get; } = typeof(SignedWindowsUpdate).Assembly
        .GetCustomAttributes<AssemblyMetadataAttribute>()
        .FirstOrDefault(item => item.Key == "WindowsUpdatePublicKey")?.Value;

    internal static Manifest VerifyManifest(string envelope, string publicKey, string expectedVersion)
    {
        using var json = JsonDocument.Parse(envelope);
        var payload = Convert.FromBase64String(json.RootElement.GetProperty("payload").GetString()!);
        var signature = Convert.FromBase64String(json.RootElement.GetProperty("signature").GetString()!);
        using var verifier = ECDsa.Create();
        var key = Convert.FromBase64String(publicKey);
        verifier.ImportSubjectPublicKeyInfo(key, out var keyLength);
        var message = Encoding.UTF8.GetBytes(SignatureContext).Concat(payload).ToArray();
        if (keyLength != key.Length || verifier.KeySize != 256 ||
            !verifier.VerifyData(message, signature, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation))
            throw new InvalidDataException("The update manifest signature is invalid.");

        using var manifest = JsonDocument.Parse(payload);
        var data = manifest.RootElement;
        var version = data.GetProperty("version").GetString();
        var size = data.GetProperty("size").GetInt64();
        var sha = data.GetProperty("sha256").GetString();
        if (version != expectedVersion || !IsCanonicalVersion(version) ||
            size <= 0 || size > MaxInstallerSize || !UpdateIntegrity.IsSha256Hex(sha))
            throw new InvalidDataException("The update manifest does not identify the selected installer.");
        return new Manifest(version!, size, sha!);
    }

    internal static bool IsInstalled(string executable)
    {
        var directory = Path.GetDirectoryName(executable);
        return directory is not null &&
            Path.GetFileName(executable).Equals("TokenTracker.exe", StringComparison.OrdinalIgnoreCase) &&
            File.Exists(Path.Combine(directory, "unins000.exe")) &&
            File.Exists(Path.Combine(directory, "unins000.dat"));
    }

    internal static async Task DownloadAndLaunchAsync(string version, string currentVersion, string executable, string publicKey)
    {
        if (!IsCanonicalVersion(version) || Version.Parse(version) <= Version.Parse(currentVersion) || !IsInstalled(executable))
            throw new InvalidOperationException("This release cannot upgrade the running installation.");

        using var deadline = new CancellationTokenSource(TimeSpan.FromMinutes(5));
        using var manifestResponse = await GetAssetAsync(version, ManifestName, deadline.Token);
        await using var manifestStream = await manifestResponse.Content.ReadAsStreamAsync(deadline.Token);
        var manifestBody = new byte[MaxManifestSize + 1];
        var length = await manifestStream.ReadAtLeastAsync(manifestBody, manifestBody.Length, false, deadline.Token);
        if (length > MaxManifestSize)
            throw new InvalidDataException("The update manifest is too large.");
        var manifest = VerifyManifest(Encoding.UTF8.GetString(manifestBody, 0, length), publicKey, version);

        var directory = Directory.CreateTempSubdirectory("tt-windows-update-").FullName;
        var installer = Path.Combine(directory, InstallerName);
        var launched = false;
        try
        {
            using var response = await GetAssetAsync(version, InstallerName, deadline.Token);
            if (response.Content.Headers.ContentLength is { } contentLength && contentLength != manifest.Size)
                throw new InvalidDataException("The installer length differs from the signed manifest.");
            await using var source = await response.Content.ReadAsStreamAsync(deadline.Token);
            await using (var target = new FileStream(installer, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                await WriteVerifiedInstallerAsync(source, target, manifest, deadline.Token);

            // Keep the verified file open against replacement until Windows has started it.
            await using var sealedFile = new FileStream(installer, FileMode.Open, FileAccess.Read, FileShare.Read);
            var digest = Convert.ToHexString(await SHA256.HashDataAsync(sealedFile, deadline.Token));
            if (!UpdateIntegrity.Matches(manifest.Sha256, digest))
                throw new InvalidDataException("The installer hash differs from the signed manifest.");
            using var process = Process.Start(BuildInstallerStartInfo(installer, executable));
            if (process is null) throw new InvalidOperationException("Windows did not launch the installer.");
            launched = true;
        }
        finally
        {
            // Keep a launched installer for manual recovery/cleanup. Process
            // launch is not evidence that installation completed successfully.
            if (!launched)
            {
                try { File.Delete(installer); Directory.Delete(directory); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }
    }

    internal static ProcessStartInfo BuildInstallerStartInfo(string installer, string executable)
    {
        var info = new ProcessStartInfo(installer) { UseShellExecute = false };
        foreach (var argument in new[] {
            "/SILENT", "/NORESTART", "/CLOSEAPPLICATIONS",
            "/NORESTARTAPPLICATIONS", "/RELAUNCHAFTERUPDATE=1",
            $"/DIR={Path.GetDirectoryName(executable)}",
        })
            info.ArgumentList.Add(argument);
        return info;
    }

    internal static async Task WriteVerifiedInstallerAsync(
        Stream input, Stream output, Manifest manifest, CancellationToken cancellationToken = default)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = new byte[64 * 1024];
        long total = 0;
        int read;
        while ((read = await input.ReadAsync(buffer, cancellationToken)) > 0)
        {
            total += read;
            if (total > manifest.Size) throw new InvalidDataException("The installer exceeds its signed size.");
            hash.AppendData(buffer, 0, read);
            await output.WriteAsync(buffer.AsMemory(0, read), cancellationToken);
        }
        if (total != manifest.Size || !UpdateIntegrity.Matches(manifest.Sha256, Convert.ToHexString(hash.GetHashAndReset())))
            throw new InvalidDataException("The installer does not match the signed manifest.");
    }

    internal static bool IsAssetRedirect(Uri? uri) =>
        uri is { IsAbsoluteUri: true, Scheme: "https", IsDefaultPort: true, UserInfo.Length: 0 } &&
        (uri.Host.Equals("release-assets.githubusercontent.com", StringComparison.OrdinalIgnoreCase) ||
         uri.Host.Equals("objects.githubusercontent.com", StringComparison.OrdinalIgnoreCase));

    private static bool IsCanonicalVersion(string? value) =>
        Version.TryParse(value, out var version) && version.Build >= 0 && version.Revision < 0 &&
        version.ToString(3) == value;

    private static async Task<HttpResponseMessage> GetAssetAsync(string version, string name, CancellationToken cancellationToken)
    {
        var uri = new Uri($"https://github.com/01UNCLEDOG01/TokenTracker-Plus/releases/download/v{version}/{name}");
        var response = await DownloadClient.GetAsync(uri, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        if (response.StatusCode is HttpStatusCode.Redirect or HttpStatusCode.TemporaryRedirect or HttpStatusCode.PermanentRedirect)
        {
            var redirect = response.Headers.Location;
            response.Dispose();
            if (!IsAssetRedirect(redirect)) throw new InvalidDataException("Unexpected release asset download host.");
            response = await DownloadClient.GetAsync(redirect, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        }
        if (response.IsSuccessStatusCode) return response;
        var status = response.StatusCode;
        response.Dispose();
        throw new HttpRequestException($"Update asset returned HTTP {(int)status}.", null, status);
    }
}
