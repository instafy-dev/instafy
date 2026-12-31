package dev.instafy.studio;

import static androidx.test.platform.app.InstrumentationRegistry.getInstrumentation;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.fail;

import android.os.Bundle;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * The page's alert, confirm and prompt (docs/Capacitor.md, "The app's own page"): the app's own page
 * asks with the system's dialogs and hears the answer, and a page in a frame gets the answer of a
 * dialog nobody saw. Runs Studio's bundled page: `pnpm build && pnpm exec cap copy android` first.
 */
@RunWith(AndroidJUnit4.class)
public class InstafyPageDialogTest {
    private static final long WAIT_MS = 30_000;
    private static final String RESULT = "window.instafyDialogTest";

    private ActivityScenario<MainActivity> scenario;

    @Before
    public void openStudio() throws Exception {
        scenario = ActivityScenario.launch(MainActivity.class);
        AtomicReference<String> appOrigin = new AtomicReference<>();
        scenario.onActivity(activity -> appOrigin.set(activity.getBridge().getLocalUrl()));
        waitForValue("location.origin + ' ' + document.readyState", appOrigin.get() + " complete", 60_000);
    }

    @After
    public void closeStudio() {
        scenario.close();
    }

    @Test
    public void theAppsOwnPageAsksAndHearsTheAnswer() throws Exception {
        ask("confirm('Confirm from the page')");
        answer("Confirm from the page", "OK");
        waitForValue(RESULT, "true", WAIT_MS);

        ask("confirm('Confirm from the page')");
        answer("Confirm from the page", "Cancel");
        waitForValue(RESULT, "false", WAIT_MS);

        ask("alert('Alert from the page')");
        answer("Alert from the page", "OK");
        waitForValue(RESULT, "undefined", WAIT_MS);

        ask("prompt('Prompt from the page')");
        type("Prompt from the page", "typed text");
        answer("Prompt from the page", "OK");
        waitForValue(RESULT, "typed text", WAIT_MS);

        ask("prompt('Prompt from the page')");
        answer("Prompt from the page", "Cancel");
        waitForValue(RESULT, "null", WAIT_MS);

        // A link the app was opened with can leave characters such as | in Studio's address.
        evaluate("history.replaceState(history.state, '', '/?ref=a|b{c}^d#e|f') || location.href");
        ask("confirm('Confirm from the page')");
        answer("Confirm from the page", "OK");
        waitForValue(RESULT, "true", WAIT_MS);
    }

    @Test
    public void aPageInAFrameGetsNoDialog() throws Exception {
        // A frame the page made itself, so that the page's script can call the frame's dialogs.
        evaluate("document.body.appendChild(Object.assign(document.createElement('iframe'), { id: 'dialogTestFrame' })) && true");
        String frame = "document.getElementById('dialogTestFrame').contentWindow.";

        // Answered at once: a dialog that showed would keep the page waiting.
        ask(frame + "confirm('Confirm from a frame')");
        waitForValue(RESULT, "false", 5_000);
        ask(frame + "alert('Alert from a frame')");
        waitForValue(RESULT, "undefined", 5_000);
        ask(frame + "prompt('Prompt from a frame', 'typed text')");
        waitForValue(RESULT, "null", 5_000);
        for (String message : new String[] { "Confirm from a frame", "Alert from a frame", "Prompt from a frame" }) {
            assertNull(message, find(message));
        }
    }

    /** Opens a dialog once the script has returned, so that evaluating it doesn't wait for the answer. */
    private void ask(String dialog) throws Exception {
        evaluate(RESULT + " = 'waiting'; setTimeout(() => { " + RESULT + " = String(" + dialog + "); }); true");
    }

    /** Waits for the dialog that shows `message`, taps one of its buttons and waits for it to close. */
    private static void answer(String message, String button) {
        assertNotNull("No dialog: " + message, waitFor(message));
        AccessibilityNodeInfo choice = find(button);
        assertNotNull("No " + button + " button: " + message, choice);
        choice.performAction(AccessibilityNodeInfo.ACTION_CLICK);
        long deadline = SystemClock.uptimeMillis() + WAIT_MS;
        while (find(message) != null) {
            if (SystemClock.uptimeMillis() > deadline) {
                fail("Still open: " + message);
            }
            SystemClock.sleep(100);
        }
    }

    /** Types into the text field of the dialog that shows `message`. */
    private static void type(String message, String text) {
        assertNotNull("No dialog: " + message, waitFor(message));
        AccessibilityNodeInfo field = null;
        Deque<AccessibilityNodeInfo> nodes = new ArrayDeque<>();
        nodes.add(getInstrumentation().getUiAutomation().getRootInActiveWindow());
        while (field == null && !nodes.isEmpty()) {
            AccessibilityNodeInfo node = nodes.poll();
            if (node == null) {
                continue;
            }
            if ("android.widget.EditText".contentEquals(String.valueOf(node.getClassName()))) {
                field = node;
            }
            for (int i = 0; i < node.getChildCount(); i++) {
                nodes.add(node.getChild(i));
            }
        }
        assertNotNull("No text field: " + message, field);
        Bundle arguments = new Bundle();
        arguments.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
        field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments);
    }

    private static AccessibilityNodeInfo waitFor(String text) {
        long deadline = SystemClock.uptimeMillis() + WAIT_MS;
        AccessibilityNodeInfo node = find(text);
        while (node == null && SystemClock.uptimeMillis() < deadline) {
            SystemClock.sleep(100);
            node = find(text);
        }
        return node;
    }

    /** A view in the window in front (a dialog, while one shows) whose whole text is `text`. */
    private static AccessibilityNodeInfo find(String text) {
        AccessibilityNodeInfo root = getInstrumentation().getUiAutomation().getRootInActiveWindow();
        if (root == null) {
            return null;
        }
        for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText(text)) {
            if (node.getText() != null && node.getText().toString().equalsIgnoreCase(text)) {
                return node;
            }
        }
        return null;
    }

    private void waitForValue(String script, String expected, long waitMs) throws Exception {
        String json = "\"" + expected + "\"";
        long deadline = SystemClock.uptimeMillis() + waitMs;
        String value = evaluate(script);
        while (!json.equals(value)) {
            if (SystemClock.uptimeMillis() > deadline) {
                fail(script + " is " + value + ", not " + json);
            }
            SystemClock.sleep(100);
            value = evaluate(script);
        }
    }

    private String evaluate(String script) throws Exception {
        CompletableFuture<String> value = new CompletableFuture<>();
        scenario.onActivity(activity -> activity.getBridge().getWebView().evaluateJavascript(script, value::complete));
        return value.get(10, TimeUnit.SECONDS);
    }
}
