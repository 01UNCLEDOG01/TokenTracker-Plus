namespace TokenTrackerWin;

internal static class NativeReturnUri
{
    private const string AuthPrefix = "tokentracker://auth/callback?";
    private static readonly string[] AuthQueryKeys = ["insforge_code=", "code="];

    internal static string? FindArgument(string[] args) =>
        args.FirstOrDefault(value => value.StartsWith("tokentracker://", StringComparison.OrdinalIgnoreCase));

    internal static bool TryGetAuthCode(string? value, out string code)
    {
        code = "";
        if (value is null || !Uri.TryCreate(value, UriKind.Absolute, out var uri)
            || !value.StartsWith(AuthPrefix, StringComparison.OrdinalIgnoreCase)
            || uri.AbsolutePath != "/callback"
            || uri.Query.Contains('&') || !string.IsNullOrEmpty(uri.Fragment)
            || value != value.Trim()) return false;

        var query = value[AuthPrefix.Length..];
        var matchedKey = AuthQueryKeys.FirstOrDefault(key => query.StartsWith(key, StringComparison.Ordinal));
        if (matchedKey is null) return false;
        var rawCode = query[matchedKey.Length..];
        if (rawCode.Length == 0) return false;
        code = Uri.UnescapeDataString(rawCode);
        return code.Length > 0;
    }
}
