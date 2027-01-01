package dev.instafy.studio;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.HashMap;
import java.util.Map;
import org.junit.Test;

public class InstafyFramePolicyTest {
    @Test
    public void theAppsOwnPageKeepsCapacitorsHandling() {
        for (String scheme : new String[] { "https", "instafy", "market", "intent", "mailto", null }) {
            assertTrue(String.valueOf(scheme), InstafyFramePolicy.mayNavigate(true, scheme, false));
        }
    }

    @Test
    public void aFrameKeepsWebPagesAndInlineContent() {
        for (String scheme : new String[] { "http", "https", "HTTPS", "data", "blob", "about" }) {
            assertTrue(scheme, InstafyFramePolicy.mayNavigate(false, scheme, false));
        }
    }

    @Test
    public void aFrameOpensMailCallsAndMessagesOnlyAfterATap() {
        for (String scheme : new String[] { "mailto", "tel", "sms" }) {
            assertTrue(scheme, InstafyFramePolicy.mayNavigate(false, scheme, true));
            assertFalse(scheme, InstafyFramePolicy.mayNavigate(false, scheme, false));
        }
    }

    @Test
    public void aFrameOpensNoOtherAppAndNoLinkOfThisOne() {
        for (String scheme : new String[] { "instafy", "market", "intent", "geo", "javascript", "file", "content", "", null }) {
            assertFalse(String.valueOf(scheme), InstafyFramePolicy.mayNavigate(false, scheme, true));
            assertFalse(String.valueOf(scheme), InstafyFramePolicy.mayNavigate(false, scheme, false));
        }
    }

    @Test
    public void theAppsPagesMayNotBeShownInAFrame() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-cache");
        Map<String, String> page = InstafyFramePolicy.headersFor("text/html", headers);
        assertEquals("frame-ancestors 'none'", page.get("Content-Security-Policy"));
        assertEquals("no-cache", page.get("Cache-Control"));
        assertEquals("frame-ancestors 'none'", InstafyFramePolicy.headersFor("TEXT/HTML; charset=utf-8", null).get("Content-Security-Policy"));
    }

    @Test
    public void aPolicyThePageHasIsKept() {
        Map<String, String> sandboxed = new HashMap<>();
        sandboxed.put("Content-Security-Policy", "sandbox; frame-ancestors 'none'");
        assertEquals(sandboxed, InstafyFramePolicy.headersFor("text/html", sandboxed));
        Map<String, String> other = new HashMap<>();
        other.put("content-security-policy", "default-src 'self'");
        assertEquals("default-src 'self'; frame-ancestors 'none'", InstafyFramePolicy.headersFor("text/html", other).get("content-security-policy"));
    }

    @Test
    public void otherFilesGetNoFrameRule() {
        for (String type : new String[] { "text/javascript", "application/json", "image/png", "text/css", null }) {
            assertFalse(String.valueOf(type), InstafyFramePolicy.headersFor(type, null).containsKey("Content-Security-Policy"));
        }
    }

    @Test
    public void onlyTheAppsOwnPageShowsDialogs() {
        String app = "https://localhost";
        for (String page : new String[] {
            "https://localhost", "https://localhost/", "https://localhost/chats/1?a=b#c", "HTTPS://LOCALHOST/", "https://localhost:443/",
            "https://user@localhost/",
            // As the web view writes them: characters that java.net.URI refuses stay as they are.
            "https://localhost/studio?ref=a|b", "https://localhost/?q={x}&r=a^b&s=`t`&u=100%", "https://localhost/#a|b#c",
            "https://localhost/studio/a[1]",
        }) {
            assertTrue(page, InstafyFramePolicy.mayShowDialog(app, page));
        }
        for (String page : new String[] {
            "http://localhost/", "https://localhost:8443/", "https://localhost.example.com/", "https://example.com/",
            "https://localhost@example.com/", "about:blank", "about:srcdoc", "blob:https://localhost/0b6fa3c4",
            "data:text/html,<p>Hi</p>", "data:,https://localhost/", "//localhost/", "localhost", "https:///", "", null,
        }) {
            assertFalse(String.valueOf(page), InstafyFramePolicy.mayShowDialog(app, page));
        }
    }

    @Test
    public void aDevelopmentServerIsTheAppsOwnPage() {
        assertTrue(InstafyFramePolicy.mayShowDialog("http://10.0.2.2:5173/", "http://10.0.2.2:5173/chats"));
        assertFalse(InstafyFramePolicy.mayShowDialog("http://10.0.2.2:5173/", "http://10.0.2.2:5174/"));
        assertFalse(InstafyFramePolicy.mayShowDialog("http://10.0.2.2:5173/", "https://10.0.2.2:5173/"));
        assertTrue(InstafyFramePolicy.mayShowDialog("http://dev_box.local:5173", "http://dev_box.local:5173/"));
        assertTrue(InstafyFramePolicy.mayShowDialog("http://[::1]:5173/", "http://[::1]:5173/chats"));
        assertFalse(InstafyFramePolicy.mayShowDialog("http://[::1]:5173/", "http://[::1]/"));
        assertFalse(InstafyFramePolicy.mayShowDialog(null, "https://localhost/"));
    }
}
