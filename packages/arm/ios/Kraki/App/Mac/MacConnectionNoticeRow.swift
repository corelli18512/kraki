#if os(macOS)
import SwiftUI

/// Shown over the bottom of the sidebar while the window is not signed in
/// (first sign-in or reconnect).
struct MacConnectionNoticeRow: View {
    static let height: CGFloat = 26
    let notice: String

    var body: some View {
        HStack(spacing: 7) {
            ProgressView().controlSize(.small).scaleEffect(0.75)
            Text(notice)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Color.textSecondary)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .frame(height: Self.height)
        .background(Color.surfaceSecondary.opacity(0.6))
        // Same tint as before, but opaque: it sits over the rows.
        .background(Color.surfacePrimary)
        .transition(.opacity)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("connection-notice")
    }
}

#endif
