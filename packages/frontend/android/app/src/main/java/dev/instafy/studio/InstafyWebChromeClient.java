package dev.instafy.studio;

import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;

/**
 * Capacitor's chrome client, with the page's alert, confirm and prompt only for the app's own page
 * (InstafyFramePolicy.mayShowDialog). Capacitor's dialogs don't say which page asks, so one from a
 * frame, such as a site preview, could pass for the app's own. A frame gets the answer of a dialog
 * nobody saw, as on iOS: alert returns, confirm is false and prompt null.
 */
public class InstafyWebChromeClient extends BridgeWebChromeClient {
    private final Bridge bridge;

    public InstafyWebChromeClient(Bridge bridge) {
        super(bridge);
        this.bridge = bridge;
    }

    /**
     * Takes the place of the client Capacitor made. Call it in onCreate: the client registers for
     * activity results (file choosers, permissions), which an activity allows only before it starts.
     */
    static void install(Bridge bridge) {
        bridge.getWebView().setWebChromeClient(new InstafyWebChromeClient(bridge));
    }

    @Override
    public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
        if (!InstafyFramePolicy.mayShowDialog(bridge.getAppUrl(), url)) {
            return answerUnseen(result);
        }
        return super.onJsAlert(view, url, message, result);
    }

    @Override
    public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
        if (!InstafyFramePolicy.mayShowDialog(bridge.getAppUrl(), url)) {
            return answerUnseen(result);
        }
        return super.onJsConfirm(view, url, message, result);
    }

    @Override
    public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
        if (!InstafyFramePolicy.mayShowDialog(bridge.getAppUrl(), url)) {
            return answerUnseen(result);
        }
        return super.onJsPrompt(view, url, message, defaultValue, result);
    }

    /** Handled: nothing shows, and the page hears that the dialog was closed. */
    private static boolean answerUnseen(JsResult result) {
        result.cancel();
        return true;
    }
}
