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
 * Only the app's own page gets the page's alert, confirm and prompt.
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

    /**
     * Whether a page's alert, confirm or prompt may show: only for the app's own page. The web view
     * names the address of the frame that asks, and no frame shows one of the app's pages, so the
     * app's origin (the same scheme, host and port) is its own page. A frame, at a web address,
     * about:blank, about:srcdoc, blob: or data:, gets the answer of a dialog nobody saw.
     */
    static boolean mayShowDialog(String appUrl, String pageUrl) {
        String app = origin(appUrl);
        return app != null && app.equals(origin(pageUrl));
    }

    /**
     * The scheme, host and port of an address such as https://localhost/studio?a=b, written as
     * "https://localhost:443", or null for one without a host (about:blank, blob:, data:). Only the
     * part before the path is read: the web view leaves characters such as | in a path, query or
     * fragment as they are, and a strict parser such as java.net.URI refuses them.
     */
    private static String origin(String url) {
        int separator = url == null ? -1 : url.indexOf("://");
        if (separator <= 0) {
            return null;
        }
        String scheme = url.substring(0, separator).toLowerCase(Locale.ROOT);
        int end = separator + 3;
        while (end < url.length() && "/?#\\".indexOf(url.charAt(end)) < 0) {
            end++;
        }
        String authority = url.substring(separator + 3, end).toLowerCase(Locale.ROOT);
        String hostAndPort = authority.substring(authority.lastIndexOf('@') + 1);
        int colon = hostAndPort.lastIndexOf(':');
        if (colon < hostAndPort.lastIndexOf(']')) {
            // A colon of an IPv6 address, not a port.
            colon = -1;
        }
        String host = colon < 0 ? hostAndPort : hostAndPort.substring(0, colon);
        String port = colon < 0 ? "" : hostAndPort.substring(colon + 1);
        if (!scheme.matches("[a-z][a-z0-9+.-]*") || host.isEmpty() || !port.matches("[0-9]{0,5}")) {
            return null;
        }
        return scheme + "://" + host + ":" + (port.isEmpty() ? defaultPort(scheme) : Integer.parseInt(port));
    }

    private static int defaultPort(String scheme) {
        return "https".equals(scheme) ? 443 : "http".equals(scheme) ? 80 : -1;
    }
}
