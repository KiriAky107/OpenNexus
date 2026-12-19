package cc.kronecker.opennexus.testdriver;

import android.content.Context;
import android.os.Bundle;
import android.view.accessibility.AccessibilityNodeInfo;
import java.util.List;

/** One reviewed local edit on the fixed signed copy-path fixture. */
public final class ReleaseSyncCopyPathLocalRuntimeProbe extends RuntimeProbe {
    private static final String DRIVER = "cc.kronecker.opennexus.testdriver";
    static final String NAMESPACE = "SIGNED_COPY_PATH_LOCAL";
    static final String DELETE = "release-sync-copy-path-local-delete";
    static final String MOVE = "release-sync-copy-path-local-move";
    static final String OK = "OPENNEXUS_SIGNED_COPY_PATH_LOCAL_REVIEW_COMPLETED\n";
    static final String FAILED = "OPENNEXUS_SIGNED_COPY_PATH_LOCAL_REFUSED\n";
    private enum State { NEW, CHECKING, READY, RUNNING, CLOSED }
    private State state = State.NEW;
    private String admitted;

    public ReleaseSyncCopyPathLocalRuntimeProbe() { super(true); }
    @Override protected String privatePhaseNamespace() { return NAMESPACE; }

    static boolean allowed(Object phase) {
        return DELETE.equals(phase) || MOVE.equals(phase);
    }

    @Override public synchronized void onCreate(Bundle args) {
        if (state != State.NEW) {
            finish(1, null);
            return;
        }
        state = State.CHECKING;
        try {
            Object phase = args == null || args.size() != 1 ? null : args.get("phase");
            if (state == State.CHECKING && allowed(phase)) {
                Context context = getContext();
                Context target = getTargetContext();
                if (context != null && target != null && DRIVER.equals(context.getPackageName())
                    && DRIVER.equals(target.getPackageName()) && state == State.CHECKING) {
                    admitted = (String) phase;
                    Bundle original = new Bundle();
                    original.putString("phase", admitted);
                    state = State.READY;
                    super.onCreate(original);
                    return;
                }
            }
        } catch (RuntimeException ignored) {
            // Only the fixed refusal can leave the driver.
        }
        finish(1, null);
    }

    @Override public synchronized void onStart() {
        if (state != State.READY) {
            finish(1, null);
            return;
        }
        state = State.RUNNING;
        try {
            super.onStart();
        } finally {
            if (state != State.CLOSED) finish(1, null);
        }
    }

    @Override public void sendStatus(int code, Bundle result) {
        finish(1, null);
    }

    @Override protected List<AccessibilityNodeInfo> nodes() {
        if (state != State.RUNNING) throw new IllegalStateException("Copy-path local phase closed");
        return super.nodes();
    }

    @Override public synchronized void finish(int code, Bundle original) {
        if (state == State.CLOSED) return;
        boolean running = state == State.RUNNING;
        state = State.CLOSED;
        boolean success = false;
        try {
            success = running && code == 0 && original != null && original.size() == 2
                && OK.equals(original.get("stream")) && admitted.equals(original.get("phase"));
        } catch (RuntimeException ignored) {
            // No original Bundle fields or exceptions are exported.
        }
        Bundle response = new Bundle();
        response.putString("stream", success ? OK : FAILED);
        super.finish(success ? 0 : 1, response);
    }
}
