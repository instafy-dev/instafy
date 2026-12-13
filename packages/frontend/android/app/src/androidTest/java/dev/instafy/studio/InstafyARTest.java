package dev.instafy.studio;

import static androidx.test.platform.app.InstrumentationRegistry.getInstrumentation;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.app.Activity;
import android.app.Instrumentation;
import android.util.Base64;
import android.widget.TextView;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.google.ar.core.Pose;
import io.github.sceneview.SceneView;
import io.github.sceneview.node.ModelNode;
import io.github.sceneview.node.Node;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class InstafyARTest {
    // Offset triangle, 2 by 2 metres. Exercises the actual gltfio parser and scene transforms.
    private static byte[] triangle() {
        byte[] json = ("""
            {"asset":{"version":"2.0"},"scene":0,"scenes":[{"nodes":[0]}],
            "nodes":[{"mesh":0}],"meshes":[{"primitives":[{"attributes":{"POSITION":0}}]}],
            "buffers":[{"byteLength":36}],"bufferViews":[{"buffer":0,"byteLength":36}],
            "accessors":[{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3",
              "min":[2,1,-2],"max":[4,3,-2]}]}
            """).getBytes(StandardCharsets.UTF_8);
        int size = (json.length + 3) & ~3;
        ByteBuffer data = ByteBuffer.allocate(28 + size + 36).order(ByteOrder.LITTLE_ENDIAN);
        data.putInt(0x46546c67).putInt(2).putInt(data.capacity());
        data.putInt(size).putInt(0x4e4f534a).put(json);
        while (data.position() % 4 != 0) data.put((byte) ' ');
        data.putInt(36).putInt(0x004e4942);
        for (float value : new float[] {2, 1, -2, 4, 1, -2, 2, 3, -2}) data.putFloat(value);
        return data.array();
    }

    @Test
    public void loadsAtOriginalMetreScaleAroundBottomCentre() throws Exception {
        byte[] glb = triangle();
        ARModel.validate(glb);
        try (ActivityScenario<MainActivity> app = ActivityScenario.launch(MainActivity.class)) {
            app.onActivity(activity -> {
                SceneView scene = new SceneView(activity);
                try {
                    Node pivot = InstafyARActivity.createModelPivot(scene, glb);
                    ModelNode model = (ModelNode) pivot.getChildNodes().iterator().next();
                    assertEquals(2, model.getSize().getX(), 0.0001);
                    assertEquals(2, model.getSize().getY(), 0.0001);
                    assertEquals(-3, model.getPosition().getX(), 0.0001);
                    assertEquals(-1, model.getPosition().getY(), 0.0001);
                    assertEquals(2, model.getPosition().getZ(), 0.0001);
                    pivot.destroy();
                } finally {
                    scene.destroy();
                }
            });
        }
    }

    @Test
    public void bridgeDisclosesCameraUseAndCancellationReleasesSession() throws Exception {
        try (ActivityScenario<MainActivity> app = ActivityScenario.launch(MainActivity.class)) {
            Call preview = new Call("preview");
            preview.getData().put("format", "glb");
            preview.getData().put("dataBase64", Base64.encodeToString(triangle(), Base64.NO_WRAP));
            cancel(app, R.string.ar_preview, preview);
            assertFalse(preview.getData().has("dataBase64"));
            Call measure = new Call("measure");
            cancel(app, R.string.ar_measure, measure);
            app.onActivity(activity -> assertNull(InstafyARPlugin.currentRequest()));
        }
    }

    @Test
    public void statusNeverAdvertisesUnsupportedScanning() throws Exception {
        try (ActivityScenario<MainActivity> app = ActivityScenario.launch(MainActivity.class)) {
            Call status = new Call("getStatus");
            app.onActivity(activity -> plugin(activity).getStatus(status));
            JSObject result = status.response.get(15, TimeUnit.SECONDS);
            assertEquals(result.getBoolean("preview"), result.getBoolean("measure"));
            assertFalse(result.getBoolean("scanRoom"));
            assertFalse(result.getBoolean("scanObject"));
        }
    }

    @Test
    public void measuresAllThreeAxesInMetres() {
        Pose a = Pose.makeTranslation(10, -2, 7);
        Pose b = Pose.makeTranslation(11, 0, 9);
        assertEquals(3.0, ARMeasureOverlay.distance(a, b), 0.0001);
        assertEquals(0.0, ARMeasureOverlay.distance(a, a), 0.0001);
    }

    private static void cancel(ActivityScenario<MainActivity> app, int title, Call call) throws Exception {
        Instrumentation instrumentation = getInstrumentation();
        Instrumentation.ActivityMonitor monitor = instrumentation.addMonitor(InstafyARActivity.class.getName(), null, false);
        try {
            app.onActivity(activity -> {
                if ("preview".equals(call.getMethodName())) plugin(activity).preview(call);
                else plugin(activity).measure(call);
            });
            Activity ar = monitor.waitForActivityWithTimeout(30000);
            assertNotNull(ar);
            instrumentation.runOnMainSync(() -> {
                TextView instructions = ar.findViewById(R.id.ar_instructions);
                assertEquals(ar.getString(title), instructions.getText().toString());
                assertTrue(ar.findViewById(R.id.ar_notice).isShown());
                assertTrue(ar.findViewById(R.id.ar_cancel).performClick());
            });
            assertTrue(call.response.get(30, TimeUnit.SECONDS).getBoolean("cancelled"));
        } finally {
            instrumentation.removeMonitor(monitor);
        }
    }

    private static InstafyARPlugin plugin(MainActivity activity) {
        return (InstafyARPlugin) activity.getBridge().getPlugin("InstafyAR").getInstance();
    }

    private static class Call extends PluginCall {
        final CompletableFuture<JSObject> response = new CompletableFuture<>();

        Call(String method) {
            super(null, "InstafyAR", "test-" + method, method, new JSObject());
        }

        @Override
        public void resolve(JSObject data) {
            response.complete(data);
        }

        @Override
        public void reject(String message, String code, Exception error, JSObject data) {
            response.completeExceptionally(new AssertionError(message));
        }
    }
}
