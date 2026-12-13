package dev.instafy.studio;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.text.method.LinkMovementMethod;
import android.view.GestureDetector;
import android.view.MotionEvent;
import android.view.View;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AppCompatActivity;
import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleRegistry;
import com.google.android.filament.EntityManager;
import com.google.ar.core.Anchor;
import com.google.ar.core.ArCoreApk;
import com.google.ar.core.Frame;
import com.google.ar.core.HitResult;
import com.google.ar.core.Plane;
import com.google.ar.core.TrackingState;
import com.google.ar.core.exceptions.UnavailableUserDeclinedInstallationException;
import dev.romainguy.kotlin.math.Float3;
import io.github.sceneview.SceneView;
import io.github.sceneview.ar.ARSceneView;
import io.github.sceneview.ar.node.AnchorNode;
import io.github.sceneview.node.ModelNode;
import io.github.sceneview.node.Node;
import java.nio.ByteBuffer;
import kotlin.Unit;

public class InstafyARActivity extends AppCompatActivity {
    private final LifecycleRegistry sceneLifecycle = new LifecycleRegistry(this);
    private final ActivityResultLauncher<String> camera = registerForActivityResult(
        new ActivityResultContracts.RequestPermission(),
        granted -> {
            if (granted) installAndStart();
            else fail(R.string.ar_camera_required);
        }
    );

    private boolean installRequested;
    private boolean resumed;
    private ARSceneView scene;
    private ARMeasureOverlay measurement;
    private AnchorNode placement;
    private Node pivot;
    private int rotation;
    private TextView instructions;
    private Button edit;
    private Button confirm;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (InstafyARPlugin.currentRequest() == null) {
            finish();
            return;
        }
        setContentView(R.layout.activity_instafy_ar);
        instructions = findViewById(R.id.ar_instructions);
        edit = findViewById(R.id.ar_edit);
        confirm = findViewById(R.id.ar_confirm);
        findViewById(R.id.ar_cancel).setOnClickListener(v -> finish());
        boolean measuring = InstafyARPlugin.currentRequest().model == null;
        instructions.setText(measuring ? R.string.ar_measure : R.string.ar_preview);
        edit.setText(measuring ? R.string.ar_reset : R.string.ar_rotate);
        edit.setOnClickListener(v -> editPlacement());
        TextView message = findViewById(R.id.ar_notice);
        message.setMovementMethod(LinkMovementMethod.getInstance());
        confirm.setOnClickListener(v -> {
            confirm.setEnabled(false);
            if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                installAndStart();
            } else {
                camera.launch(Manifest.permission.CAMERA);
            }
        });
    }

    private void installAndStart() {
        try {
            ArCoreApk.InstallStatus status = ArCoreApk.getInstance().requestInstall(this, !installRequested);
            if (status == ArCoreApk.InstallStatus.INSTALL_REQUESTED) {
                installRequested = true;
                return;
            }
            installRequested = false;
            scene = new ARSceneView(this);
            scene.getArCore().setCheckCameraPermission(false);
            scene.getArCore().setCheckAvailability(false);
            scene.setLifecycle(sceneLifecycle);
            scene.setOnSessionFailed(error -> {
                fail(R.string.ar_unavailable);
                return Unit.INSTANCE;
            });
            scene.setOnSessionUpdated((session, frame) -> {
                update(frame);
                return Unit.INSTANCE;
            });
            GestureDetector taps = new GestureDetector(this, new GestureDetector.SimpleOnGestureListener() {
                @Override
                public boolean onSingleTapUp(MotionEvent event) {
                    tap(event.getX(), event.getY());
                    return true;
                }
            });
            // Consume gestures here so SceneView cannot resize the model on pinch.
            scene.setOnTouchEvent((event, hit) -> {
                taps.onTouchEvent(event);
                return true;
            });
            FrameLayout surface = findViewById(R.id.ar_surface);
            findViewById(R.id.ar_disclosure).setVisibility(View.GONE);
            surface.setVisibility(View.VISIBLE);
            surface.addView(scene);
            byte[] model = InstafyARPlugin.currentRequest().model;
            instructions.setText(R.string.ar_find_plane);
            edit.setVisibility(View.VISIBLE);
            confirm.setText(model == null ? R.string.ar_use : R.string.ar_done);
            confirm.setOnClickListener(v -> confirm());
            if (model == null) {
                measurement = new ARMeasureOverlay(this);
                surface.addView(measurement);
            } else {
                try {
                    pivot = createModelPivot(scene, model);
                } catch (RuntimeException e) {
                    fail(R.string.ar_invalid_model);
                    return;
                }
            }
            if (resumed && !isFinishing()) resumeScene();
        } catch (UnavailableUserDeclinedInstallationException e) {
            finish();
        } catch (Exception | LinkageError e) {
            fail(R.string.ar_unavailable);
        }
    }

    static Node createModelPivot(SceneView scene, byte[] bytes) {
        ModelNode model = new ModelNode(
            scene.getModelLoader().createModelInstance(ByteBuffer.wrap(bytes), resource -> {
                throw new IllegalArgumentException("External resources are disabled");
            }),
            false, null, null
        );
        if (model.getRenderableNodes().isEmpty()) throw new IllegalArgumentException("No visible mesh");
        // Keep glTF's metres unchanged. Rotate around the bottom centre, even for an offset mesh.
        float[] centre = model.getBoundingBox().getCenter();
        float[] half = model.getBoundingBox().getHalfExtent();
        model.setPosition(new Float3(-centre[0], half[1] - centre[1], -centre[2]));
        Node pivot = new Node(scene.getEngine(), EntityManager.get().create());
        pivot.addChildNode(model);
        return pivot;
    }

    private void tap(float x, float y) {
        Frame frame = scene.getFrame();
        if (frame == null || frame.getCamera().getTrackingState() != TrackingState.TRACKING) return;
        if (measurement != null && measurement.complete()) return;
        try {
            for (HitResult hit : frame.hitTest(x, y)) {
                if (!(hit.getTrackable() instanceof Plane plane)) continue;
                if (plane.getTrackingState() != TrackingState.TRACKING || !plane.isPoseInPolygon(hit.getHitPose())) continue;
                if (measurement != null) {
                    measurement.mark(hit.createAnchor());
                } else {
                    if (plane.getType() != Plane.Type.HORIZONTAL_UPWARD_FACING) continue;
                    moveModel(hit.createAnchor());
                }
                update(frame);
                return;
            }
        } catch (RuntimeException e) {
            // Tracking can pause between the touch and the hit test. Keep the existing anchors.
        }
        Toast.makeText(this, R.string.ar_missed, Toast.LENGTH_SHORT).show();
    }

    private void moveModel(Anchor anchor) {
        if (placement == null) {
            placement = new AnchorNode(scene.getEngine(), anchor, null, null, null, null);
            placement.addChildNode(pivot);
            scene.addChildNode(placement);
        } else {
            placement.detachAnchor();
            placement.setAnchor(anchor);
        }
    }

    private void editPlacement() {
        if (measurement != null) {
            measurement.reset();
            edit.setEnabled(false);
            confirm.setEnabled(false);
        } else {
            rotation = (rotation + 30) % 360;
            pivot.setRotation(new Float3(0, rotation, 0));
        }
    }

    private void update(Frame frame) {
        int message = R.string.ar_find_plane;
        boolean ready;
        if (measurement != null) {
            boolean tracking = measurement.update(frame.getCamera());
            edit.setEnabled(measurement.hasStart());
            ready = tracking && measurement.complete() && measurement.metres() > 0;
            if (tracking) {
                message = measurement.complete() ? R.string.ar_distance :
                    measurement.hasStart() ? R.string.ar_second_point : R.string.ar_first_point;
            }
        } else {
            boolean tracking = frame.getCamera().getTrackingState() == TrackingState.TRACKING;
            ready = tracking && placement != null && placement.getTrackingState() == TrackingState.TRACKING;
            edit.setEnabled(ready);
            if (tracking) message = ready ? R.string.ar_move : R.string.ar_place;
        }
        confirm.setEnabled(ready);
        String text = message == R.string.ar_distance ? getString(message, measurement.metres()) : getString(message);
        if (!text.contentEquals(instructions.getText())) instructions.setText(text);
    }

    private void confirm() {
        Frame frame = scene.getFrame();
        if (frame == null) return;
        update(frame);
        if (!confirm.isEnabled()) return;
        Intent result = new Intent();
        if (measurement != null) result.putExtra("metres", measurement.metres());
        setResult(RESULT_OK, result);
        finish();
    }

    private void fail(int message) {
        setResult(RESULT_FIRST_USER, new Intent().putExtra("error", getString(message)));
        finish();
    }

    // ARCore can fail to reopen the camera after backgrounding. Resume SceneView inside
    // this boundary so camera errors return to the plugin instead of escaping the lifecycle.
    private void resumeScene() {
        try {
            sceneLifecycle.setCurrentState(Lifecycle.State.RESUMED);
        } catch (Exception | LinkageError e) {
            fail(R.string.ar_unavailable);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (isFinishing()) return;
        resumed = true;
        if (installRequested) installAndStart();
        else if (scene != null) resumeScene();
    }

    @Override
    protected void onPause() {
        resumed = false;
        if (sceneLifecycle.getCurrentState().isAtLeast(Lifecycle.State.STARTED)) {
            sceneLifecycle.setCurrentState(Lifecycle.State.CREATED);
        }
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (measurement != null) measurement.reset();
        if (placement != null) placement.destroy();
        if (pivot != null) pivot.destroy();
        if (scene != null) scene.destroy();
        super.onDestroy();
    }
}
