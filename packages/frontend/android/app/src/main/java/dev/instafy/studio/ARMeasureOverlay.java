package dev.instafy.studio;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PointF;
import android.opengl.Matrix;
import android.view.View;
import com.google.ar.core.Anchor;
import com.google.ar.core.Camera;
import com.google.ar.core.Pose;
import com.google.ar.core.TrackingState;

/** Project the two tracked anchors through the current camera, including as the user walks around. */
final class ARMeasureOverlay extends View {
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final float density = getResources().getDisplayMetrics().density;
    private final float[] view = new float[16];
    private final float[] projection = new float[16];
    private final float[] viewProjection = new float[16];
    private final PointF start = new PointF();
    private final PointF end = new PointF();
    private boolean showStart;
    private boolean showEnd;
    private Anchor first;
    private Anchor second;

    ARMeasureOverlay(Context context) {
        super(context);
        paint.setStrokeWidth(3 * density);
    }

    boolean hasStart() {
        return first != null;
    }

    boolean complete() {
        return second != null;
    }

    void mark(Anchor anchor) {
        if (first == null) first = anchor;
        else second = anchor;
    }

    void reset() {
        if (first != null) first.detach();
        if (second != null) second.detach();
        first = second = null;
        showStart = showEnd = false;
        invalidate();
    }

    boolean update(Camera camera) {
        boolean tracking = camera.getTrackingState() == TrackingState.TRACKING &&
            (first == null || first.getTrackingState() == TrackingState.TRACKING) &&
            (second == null || second.getTrackingState() == TrackingState.TRACKING);
        if (tracking && first != null) {
            camera.getViewMatrix(view, 0);
            camera.getProjectionMatrix(projection, 0, 0.01f, 100f);
            Matrix.multiplyMM(viewProjection, 0, projection, 0, view, 0);
            showStart = project(first.getPose(), start);
            showEnd = second != null && project(second.getPose(), end);
            invalidate();
        } else if (showStart || showEnd) {
            showStart = showEnd = false;
            invalidate();
        }
        return tracking;
    }

    double metres() {
        return complete() ? distance(first.getPose(), second.getPose()) : 0;
    }

    static double distance(Pose a, Pose b) {
        return Math.hypot(Math.hypot(a.tx() - b.tx(), a.ty() - b.ty()), a.tz() - b.tz());
    }

    private boolean project(Pose pose, PointF point) {
        float[] m = viewProjection;
        float x = pose.tx(), y = pose.ty(), z = pose.tz();
        float w = m[3] * x + m[7] * y + m[11] * z + m[15];
        if (w <= 0.01f) return false;
        float nx = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w;
        float ny = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
        point.set((1 + nx) * getWidth() / 2, (1 - ny) * getHeight() / 2);
        return true;
    }

    @Override
    protected void onDraw(Canvas canvas) {
        paint.setColor(Color.WHITE);
        if (showStart && showEnd) canvas.drawLine(start.x, start.y, end.x, end.y, paint);
        if (showStart) drawMarker(canvas, start);
        if (showEnd) drawMarker(canvas, end);
    }

    private void drawMarker(Canvas canvas, PointF point) {
        paint.setColor(Color.WHITE);
        canvas.drawCircle(point.x, point.y, 8 * density, paint);
        paint.setColor(0xFF1565C0);
        canvas.drawCircle(point.x, point.y, 5 * density, paint);
    }
}
