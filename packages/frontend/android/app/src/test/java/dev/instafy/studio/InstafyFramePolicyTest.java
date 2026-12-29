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
}
