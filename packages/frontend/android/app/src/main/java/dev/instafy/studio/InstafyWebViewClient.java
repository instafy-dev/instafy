package dev.instafy.studio;

import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;

/** Capacitor's web view client, with what a page in a frame may load or open (InstafyFramePolicy). */
public class InstafyWebViewClient extends BridgeWebViewClient {
    public InstafyWebViewClient(Bridge bridge) {
        super(bridge);
    }

    /** Puts the client in place, and the same page rule on what a service worker fetches through Capacitor. */
    static void install(Bridge bridge) {
        bridge.setWebViewClient(new InstafyWebViewClient(bridge));
        if (!bridge.getConfig().isResolveServiceWorkerRequests()) {
            return;
        }
        ServiceWorkerController.getInstance().setServiceWorkerClient(
            new ServiceWorkerClient() {
                @Override
                public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                    return keepOutOfFrames(bridge.getLocalServer().shouldInterceptRequest(request));
                }
            }
        );
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        return keepOutOfFrames(super.shouldInterceptRequest(view, request));
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        if (!InstafyFramePolicy.mayNavigate(request.isForMainFrame(), request.getUrl().getScheme(), request.hasGesture())) {
            // Handled: nothing loads and nothing opens.
            return true;
        }
        return super.shouldOverrideUrlLoading(view, request);
    }

    private static WebResourceResponse keepOutOfFrames(WebResourceResponse response) {
        if (response != null) {
            response.setResponseHeaders(InstafyFramePolicy.headersFor(response.getMimeType(), response.getResponseHeaders()));
        }
        return response;
    }
}
