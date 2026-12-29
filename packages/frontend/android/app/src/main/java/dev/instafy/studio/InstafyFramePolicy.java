package dev.instafy.studio;

import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * What a page in a frame, such as a site preview, may load or open (docs/Capacitor.md, "The app's own
 * page"). The app's own pages are never shown in a frame. A frame that moves itself may go to web
 * pages and inline content, and to mail, a call or a message after a tap, as in a browser.
 *
 * <p>Plain values in and out, so that a JVM test can cover it.
 */
final class InstafyFramePolicy {
    private static final List<String> FRAME_CONTENT = Arrays.asList("http", "https", "data", "blob", "about");
    private static final List<String> AFTER_A_TAP = Arrays.asList("mailto", "tel", "sms");

    private InstafyFramePolicy() {}

    private static final String CONTENT_SECURITY_POLICY = "Content-Security-Policy";
    private static final String NO_FRAMES = "frame-ancestors 'none'";

    /**
     * The headers of a response the app serves: a page may not be shown in a frame. A policy the
     * page already has is kept, with the frame rule added unless it has one.
     */
    static Map<String, String> headersFor(String mimeType, Map<String, String> headers) {
        Map<String, String> result = headers == null ? new HashMap<>() : new HashMap<>(headers);
        if (mimeType == null || !mimeType.toLowerCase(Locale.ROOT).startsWith("text/html")) {
            return result;
        }
        for (Map.Entry<String, String> header : result.entrySet()) {
            if (CONTENT_SECURITY_POLICY.equalsIgnoreCase(header.getKey())) {
                String policy = header.getValue() == null ? "" : header.getValue();
                if (!policy.toLowerCase(Locale.ROOT).contains("frame-ancestors")) {
                    header.setValue(policy.trim().isEmpty() ? NO_FRAMES : policy + "; " + NO_FRAMES);
                }
                return result;
            }
        }
        result.put(CONTENT_SECURITY_POLICY, NO_FRAMES);
        return result;
    }

    /** Whether a navigation may go on to Capacitor's own handling. */
    static boolean mayNavigate(boolean isForMainFrame, String scheme, boolean hasGesture) {
        if (isForMainFrame) {
            return true;
        }
        String normalized = scheme == null ? "" : scheme.toLowerCase(Locale.ROOT);
        return FRAME_CONTENT.contains(normalized) || (hasGesture && AFTER_A_TAP.contains(normalized));
    }
}
