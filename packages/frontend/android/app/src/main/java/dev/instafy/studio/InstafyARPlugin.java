package dev.instafy.studio;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.Context;
import android.content.Intent;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.ar.core.ArCoreApk;
import java.io.IOException;

@CapacitorPlugin(name = "InstafyAR")
public class InstafyARPlugin extends Plugin {
    // The main thread owns one request. Intent extras and saved state must never contain a GLB
    // (the Android binder limit is much smaller). Process death simply cancels the request.
    static final class Request {
        final byte[] model;

        Request(byte[] model) {
            this.model = model;
        }
    }

    private static Request pending;

    static Request currentRequest() {
        return pending;
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        try {
            if (supportsRendering(getContext())) {
                ArCoreApk.getInstance().checkAvailabilityAsync(getContext(), result -> status(call, result.isSupported()));
                return;
            }
        } catch (RuntimeException | LinkageError unavailable) {
            // The rest of Instafy works without Google Play Services for AR.
        }
        status(call, false);
    }

    static boolean supportsRendering(Context context) {
        ActivityManager manager = context.getSystemService(ActivityManager.class);
        return manager != null && manager.getDeviceConfigurationInfo().reqGlEsVersion >= 0x30000;
    }

    private void status(PluginCall call, boolean supported) {
        JSObject result = new JSObject();
        result.put("preview", supported);
        result.put("measure", supported);
        result.put("scanObject", false);
        result.put("scanRoom", false);
        call.resolve(result);
    }

    @PluginMethod
    public void preview(PluginCall call) {
        String encoded = call.getString("dataBase64");
        call.getData().remove("dataBase64"); // Capacitor persists pending call options in the activity bundle.
        if (!"glb".equals(call.getString("format")) || encoded == null || encoded.length() > ARModel.MAX_BYTES / 3 * 4) {
            call.reject("Android AR requires a self-contained GLB up to 12 MiB.");
            return;
        }
        try {
            byte[] bytes = Base64.decode(encoded, Base64.NO_WRAP);
            ARModel.validate(bytes);
            launch(call, new Request(bytes));
        } catch (IOException | IllegalArgumentException e) {
            call.reject("Invalid GLB. Use a single embedded binary buffer and no external resources.");
        }
    }

    @PluginMethod
    public void measure(PluginCall call) {
        launch(call, new Request(null));
    }

    private void launch(PluginCall call, Request request) {
        Activity activity = getActivity();
        if (activity == null || !supportsRendering(activity)) {
            call.reject("AR is unavailable on this device.");
            return;
        }
        activity.runOnUiThread(() -> {
            if (pending != null) {
                call.reject("An AR session is already running.");
                return;
            }
            pending = request;
            try {
                startActivityForResult(call, new Intent(activity, InstafyARActivity.class), "arResult");
            } catch (RuntimeException e) {
                pending = null;
                call.reject("Unable to start AR.");
            }
        });
    }

    @ActivityCallback
    private void arResult(PluginCall call, ActivityResult result) {
        pending = null;
        if (call == null) return;
        Intent data = result.getData();
        JSObject response = new JSObject();
        if (result.getResultCode() == Activity.RESULT_CANCELED) {
            response.put("cancelled", true);
        } else if (result.getResultCode() != Activity.RESULT_OK) {
            call.reject(data == null ? "AR is unavailable." : data.getStringExtra("error"));
            return;
        } else if ("measure".equals(call.getMethodName())) {
            double metres = data == null ? 0 : data.getDoubleExtra("metres", 0);
            if (!Double.isFinite(metres) || metres <= 0) {
                call.reject("No valid AR measurement was captured.");
                return;
            }
            response.put("metres", metres);
        }
        call.resolve(response);
    }
}
