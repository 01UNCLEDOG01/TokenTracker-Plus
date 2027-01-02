import Foundation

/// The name the shell shows to people.
///
/// Deliberately separate from the install identity: on the Nectarlet research
/// branch the product may be rebranded for readers while the bundle id, the
/// .app product name, `CFBundleName`, the data directory, the signing identity
/// and the update channel all stay those of the shipped V1.65 line. Nothing
/// here may be used to build a path, a defaults key or a release identity.
enum NativeBrand {
    /// Window title, status item, About row and quit item.
    static let name = "拾蜜 Nectarlet"
    /// Menu-bar length surfaces (tooltips, accessibility labels).
    static let short = "拾蜜"

    static func about(_ version: String) -> String { "\(name) \(version)" }
    static func quitTitle() -> String { "退出 \(name)" }
}
