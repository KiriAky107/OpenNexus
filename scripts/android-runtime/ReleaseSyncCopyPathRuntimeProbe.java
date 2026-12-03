package cc.kronecker.opennexus.testdriver;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.content.Context;
import android.os.Bundle;

/** Unregistered release driver that observes an already-open copy-path review. */
public final class ReleaseSyncCopyPathRuntimeProbe extends Instrumentation {
    private static final String DRIVER = "cc.kronecker.opennexus.testdriver";
    private static final String PHASE = "release-sync-copy-path-observe";
    private static final String OBSERVED = "OPENNEXUS_RELEASE_SYNC_COPY_PATH_OBSERVED\n";
    private static final String REFUSED = "OPENNEXUS_RELEASE_SYNC_COPY_PATH_REFUSED\n";

    private enum State { NEW, VALIDATING, READY, OBSERVING, CLOSED }

    private State state = State.NEW;
    private ReleaseSyncCopyPathReview review;

    @Override
    public synchronized void onCreate(Bundle args) {
        if (state != State.NEW) {
            complete(false);
            return;
        }
        state = State.VALIDATING;
        try {
            if (args != null && args.size() == 1 && PHASE.equals(args.get("phase"))
                && ownsDriver(State.VALIDATING)) {
                Bundle original = new Bundle();
                original.putString("phase", PHASE);
                super.onCreate(original);
                if (state == State.VALIDATING) {
                    state = State.READY;
                    start();
                }
                return;
            }
        } catch (RuntimeException ignored) {
            // Only the static refusal is published.
        }
        complete(false);
    }

    private boolean ownsDriver(State expected) {
        Context context = getContext();
        if (state != expected || context == null || !DRIVER.equals(context.getPackageName())
            || state != expected) return false;
        Context target = getTargetContext();
        return state == expected && target != null && DRIVER.equals(target.getPackageName()) && state == expected;
    }

    @Override
    public synchronized void onStart() {
        if (state != State.READY) {
            complete(false);
            return;
        }
        state = State.OBSERVING;
        boolean observed = false;
        try {
            if (ownsDriver(State.OBSERVING)) observed = observeForeground();
        } catch (RuntimeException ignored) {
            // An unavailable or changed foreground is a static refusal.
        } finally {
            complete(observed);
        }
    }

    private boolean observeForeground() {
        UiAutomation automation = getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
        if (state != State.OBSERVING || automation == null) return false;
        AccessibilityServiceInfo service = automation.getServiceInfo();
        if (state != State.OBSERVING || service == null) return false;
        int windowFlag = AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
        if ((service.flags & windowFlag) == 0) {
            service.flags |= windowFlag;
            automation.setServiceInfo(service);
            if (state != State.OBSERVING) return false;
        }
        review = new ReleaseSyncCopyPathReview(automation);
        review.observeRecreatedPath();
        return state == State.OBSERVING;
    }

    @Override
    public synchronized void finish(int code, Bundle result) {
        complete(false);
    }

    private void complete(boolean observed) {
        if (state == State.CLOSED) return;
        state = State.CLOSED;
        if (review != null) {
            review.close();
            review = null;
        }
        Bundle result = new Bundle();
        result.putString("stream", observed ? OBSERVED : REFUSED);
        super.finish(observed ? 0 : 1, result);
    }
}
