using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using TokenTrackerWin;
using Xunit;

public sealed class SignedWindowsUpdateTests
{
    [Fact]
    public void RequiresTheBundledSignerAndExactVersion()
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        using var other = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        const string version = "1.65.0";
        var payload = JsonSerializer.SerializeToUtf8Bytes(new { version, size = 123, sha256 = new string('a', 64) });
        var message = Encoding.UTF8.GetBytes(SignedWindowsUpdate.SignatureContext).Concat(payload).ToArray();
        var signature = key.SignData(message, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        var envelope = JsonSerializer.Serialize(new { payload = Convert.ToBase64String(payload), signature = Convert.ToBase64String(signature) });
        var publicKey = Convert.ToBase64String(key.ExportSubjectPublicKeyInfo());
        Assert.Equal(123, SignedWindowsUpdate.VerifyManifest(envelope, publicKey, version).Size);
        Assert.Throws<InvalidDataException>(() => SignedWindowsUpdate.VerifyManifest(envelope, publicKey, "1.64.5"));
        Assert.Throws<InvalidDataException>(() =>
            SignedWindowsUpdate.VerifyManifest(envelope, Convert.ToBase64String(other.ExportSubjectPublicKeyInfo()), version));
    }

    [Fact]
    public async Task RequiresTheSignedSizeAndDigestBeforeInstalling()
    {
        var bytes = "test installer"u8.ToArray();
        var expected = new SignedWindowsUpdate.Manifest("1.65.0", bytes.Length, Convert.ToHexString(SHA256.HashData(bytes)));
        await using var output = new MemoryStream();
        await SignedWindowsUpdate.WriteVerifiedInstallerAsync(new MemoryStream(bytes), output, expected);
        Assert.Equal(bytes, output.ToArray());
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            SignedWindowsUpdate.WriteVerifiedInstallerAsync(new MemoryStream(bytes), Stream.Null, expected with { Size = bytes.Length - 1 }));
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            SignedWindowsUpdate.WriteVerifiedInstallerAsync(new MemoryStream(bytes), Stream.Null, expected with { Sha256 = new string('a', 64) }));
    }

    [Fact]
    public void RestrictedRedirectAndInstallerArgumentsPreserveInstallDirectory()
    {
        Assert.True(SignedWindowsUpdate.IsAssetRedirect(new Uri("https://release-assets.githubusercontent.com/path")));
        Assert.False(SignedWindowsUpdate.IsAssetRedirect(new Uri("https://release-assets.githubusercontent.com.example/path")));
        Assert.False(SignedWindowsUpdate.IsAssetRedirect(new Uri("http://release-assets.githubusercontent.com/path")));
        var exe = Path.Combine(Path.GetTempPath(), "Token Tracker", "TokenTracker.exe");
        var info = SignedWindowsUpdate.BuildInstallerStartInfo("setup.exe", exe);
        Assert.False(info.UseShellExecute);
        Assert.Contains($"/DIR={Path.GetDirectoryName(exe)}", info.ArgumentList);
        Assert.Contains("/RELAUNCHAFTERUPDATE=1", info.ArgumentList);
        Assert.Contains("/SILENT", info.ArgumentList);
        Assert.DoesNotContain("/SUPPRESSMSGBOXES", info.ArgumentList);
        Assert.Contains("/NORESTART", info.ArgumentList);
        Assert.Contains("/NORESTARTAPPLICATIONS", info.ArgumentList);
    }

    [Fact]
    public async Task RefusesDowngradesNonCanonicalVersionsAndPortableCopies()
    {
        var root = Path.Combine(Path.GetTempPath(), "tt-signed-update-" + Guid.NewGuid().ToString("N"));
        var exe = Path.Combine(root, "TokenTracker.exe");
        Directory.CreateDirectory(root);
        try
        {
            // A portable copy without the Inno uninstaller must never enter the installer path.
            await Assert.ThrowsAsync<InvalidOperationException>(() =>
                SignedWindowsUpdate.DownloadAndLaunchAsync("1.64.7", "1.64.6", exe, "AA=="));
            Assert.False(SignedWindowsUpdate.IsInstalled(exe));

            File.WriteAllText(Path.Combine(root, "unins000.exe"), "");
            File.WriteAllText(Path.Combine(root, "unins000.dat"), "");
            Assert.True(SignedWindowsUpdate.IsInstalled(exe));

            // Same version, downgrade and non-canonical tags are rejected before any download starts.
            foreach (var version in new[] { "1.64.6", "1.64.5", "1.64", "1.64.7-beta", "1.64.7.1" })
                await Assert.ThrowsAsync<InvalidOperationException>(() =>
                    SignedWindowsUpdate.DownloadAndLaunchAsync(version, "1.64.6", exe, "AA=="));
            Assert.False(SignedWindowsUpdate.IsInstalled(Path.Combine(root, "Other.exe")));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }
}
