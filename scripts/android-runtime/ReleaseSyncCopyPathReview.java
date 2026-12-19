package cc.kronecker.opennexus.testdriver;

import android.app.UiAutomation;
import android.os.Build;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.function.Consumer;

/** Read-only continuity checks for the owned release recreated-path fixture. */
final class ReleaseSyncCopyPathReview {
    private static final String WARNING = "The remote deletion applies to an older file. "
        + "A different local file now uses this path. A version at another path may still be kept.";
    private static final String TITLE = "Review sync conflict decision";
    private static final String CONFIRM = "Confirm this original content";
    private static final String COPY_EFFECT =
        "Save the local content at the chosen copy path, then remove the current file from the original path.";
    private static final String COPY_PATH = "notes/Résumé.md/part.md/nested-copy.md";
    private static final String REJECTION_ALERT = "Last recorded sync error · "
        + "The destination conflicts with an existing file or a path needed for this resolution. (PATH_CONFLICT)";
    private static final String CHECK_ORIGINAL = "The copy path conflicts. Read the original decision before continuing.";
    private static final String MISSING_ORIGINAL =
        "The original decision was not saved. Review the conflict and choose another copy path.";
    private static final String READ_ORIGINAL = "Read original decision";
    private static final String RESELECT = "Go back and choose another copy path";
    private static final String RESUME = "Review and continue original decision";
    private static final String COPY_CHOICE = "Save local copy and use remote";
    private static final String PATH_LABEL = "Relative copy path";
    private static final String PATH_PLACEHOLDER = "attachments/note-copy.md";
    private static final String APP = ReleaseScene.application(true);
    private static final int MAX_ACTIVE_NODES = 2500;
    private static final int MAX_DIALOG_NODES = 128;
    private static final int MAX_PARENT_DEPTH = 8;

    private enum Phase { INITIAL, REVIEW, FROZEN, RECHECKED, REJECTED, RESELECT, CLOSED }

    private final UiAutomation automation;
    private Phase phase = Phase.INITIAL;
    private boolean observing;
    private int window = -1;
    private String frozenDigest;

    ReleaseSyncCopyPathReview(UiAutomation automation) {
        this.automation = Objects.requireNonNull(automation);
    }

    void observeRecreatedPath() {
        observe(Phase.INITIAL, Phase.REVIEW, nodes -> requireVisibleInWindow(nodes, window, WARNING));
    }

    void observeFrozenCopy() {
        observe(Phase.REVIEW, Phase.FROZEN, nodes -> frozenDigest = displayedCopyDigest(nodes));
    }

    void recheckFrozenCopy() {
        observe(Phase.FROZEN, Phase.RECHECKED, nodes -> {
            if (!frozenDigest.equals(displayedCopyDigest(nodes))) throw refused();
        });
    }

    private String displayedCopyDigest(List<AccessibilityNodeInfo> nodes) {
        List<AccessibilityNodeInfo> parents = new ArrayList<>();
        try {
            AccessibilityNodeInfo confirm = requireVisibleInWindow(nodes, window, CONFIRM);
            if (!confirm.isEnabled()) throw refused();

            AccessibilityNodeInfo parent = confirm;
            for (int depth = 0; depth < MAX_PARENT_DEPTH; depth++) {
                parent = parent.getParent();
                if (parent == null) break;
                parents.add(parent);
                requireOwned(parent, window);
                String digest = dialogDigest(parent, window);
                if (digest != null) return digest;
            }
            throw refused();
        } finally {
            recycle(parents);
        }
    }

    // These snapshots describe visible UI. They cannot authorize or attest input or Native writes.
    void observeRejectedCopy() {
        observe(Phase.RECHECKED, Phase.REJECTED, nodes -> {
            requireVisibleInWindow(nodes, window, REJECTION_ALERT);
            requireVisibleInWindow(nodes, window, CHECK_ORIGINAL);
            if (!requireVisibleInWindow(nodes, window, READ_ORIGINAL).isEnabled()) throw refused();
            requireAbsent(nodes, window, RESELECT, RESUME, CONFIRM);
        });
    }

    void observeReselectAvailable() {
        observe(Phase.REJECTED, Phase.RESELECT, nodes -> {
            requireVisibleInWindow(nodes, window, MISSING_ORIGINAL);
            if (!requireVisibleInWindow(nodes, window, RESELECT).isEnabled()) throw refused();
            requireAbsent(nodes, window, CHECK_ORIGINAL, RESUME, CONFIRM);
        });
    }

    void observeReopenedReview() {
        observe(Phase.RESELECT, Phase.CLOSED, nodes -> {
            requireVisibleInWindow(nodes, window, WARNING);
            requireAbsent(nodes, window, READ_ORIGINAL, RESELECT, RESUME, CONFIRM);
            if (requireVisibleInWindow(nodes, window, COPY_CHOICE).isEnabled()) throw refused();

            AccessibilityNodeInfo field = null;
            for (AccessibilityNodeInfo node : nodes) {
                if (!sameWindow(node, window) || !node.isVisibleToUser()
                    || node.isPassword() || !node.isEditable() || !hasCopyPathLabel(node, window)) continue;
                if (field != null) throw refused();
                field = node;
            }
            if (field == null || !field.isEnabled()) throw refused();
            CharSequence value = field.getText();
            if (value != null && value.length() != 0
                && !(field.isShowingHintText() && PATH_PLACEHOLDER.contentEquals(value))) throw refused();
        });
    }

    synchronized void close() {
        phase = Phase.CLOSED;
        window = -1;
        frozenDigest = null;
    }

    private synchronized void observe(Phase expected, Phase next, Consumer<List<AccessibilityNodeInfo>> inspect) {
        if (observing || phase != expected) {
            close();
            throw refused();
        }
        observing = true;
        try {
            List<AccessibilityNodeInfo> nodes = readActiveNodes();
            try {
                int observedWindow = activeWindow(nodes);
                if (window >= 0 && window != observedWindow) throw refused();
                window = observedWindow;
                inspect.accept(nodes);
            } finally {
                recycle(nodes);
            }
            if (phase != expected) throw refused();
            if (next == Phase.CLOSED) close();
            else phase = next;
        } catch (RuntimeException error) {
            close();
            throw refused();
        } catch (Error error) {
            close();
            throw error;
        } finally {
            observing = false;
        }
    }

    private List<AccessibilityNodeInfo> readActiveNodes() {
        if (Build.VERSION.SDK_INT >= 34) automation.clearCache();
        AccessibilityNodeInfo root = automation.getRootInActiveWindow();
        if (root == null) throw refused();
        List<AccessibilityNodeInfo> nodes = new ArrayList<>();
        nodes.add(root);
        boolean completed = false;
        try {
            int window = activeWindow(nodes);
            requireActiveApplicationWindow(window);
            for (int row = 0; row < nodes.size(); row++) {
                AccessibilityNodeInfo node = nodes.get(row);
                if (!sameWindow(node, window)) throw refused();
                if (node.isPassword()) continue;
                for (int index = 0; index < node.getChildCount(); index++) {
                    if (nodes.size() >= MAX_ACTIVE_NODES - 1) throw refused();
                    AccessibilityNodeInfo child = node.getChild(index);
                    if (child == null) throw refused();
                    nodes.add(child);
                }
            }
            completed = true;
            return nodes;
        } finally {
            if (!completed) recycle(nodes);
        }
    }

    private void requireActiveApplicationWindow(int id) {
        List<AccessibilityWindowInfo> windows = automation.getWindows();
        int matches = 0;
        try {
            for (AccessibilityWindowInfo window : windows) {
                if (window.getId() != id) continue;
                if (!window.isActive() || !window.isFocused() || window.getDisplayId() != 0
                    || window.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) throw refused();
                matches++;
            }
            if (matches != 1) throw refused();
        } finally {
            for (AccessibilityWindowInfo window : windows) window.recycle();
        }
    }

    private static boolean hasCopyPathLabel(AccessibilityNodeInfo field, int window) {
        AccessibilityNodeInfo label = field.getLabeledBy();
        if (label != null) {
            try {
                return sameWindow(label, window) && !label.isPassword() && !label.isEditable()
                    && AuthRuntimeProbe.label(label, PATH_LABEL);
            } finally {
                label.recycle();
            }
        }

        // The HTML label can instead be exposed as the immediate AX parent.
        AccessibilityNodeInfo parent = field.getParent();
        if (parent == null) return false;
        try {
            return sameWindow(parent, window) && !parent.isPassword() && !parent.isEditable()
                && parent.getChildCount() == 1 && AuthRuntimeProbe.label(parent, PATH_LABEL);
        } finally {
            parent.recycle();
        }
    }

    private static int activeWindow(List<AccessibilityNodeInfo> nodes) {
        if (nodes.isEmpty() || nodes.size() >= MAX_ACTIVE_NODES) throw refused();
        AccessibilityNodeInfo root = nodes.get(0);
        int window = root.getWindowId();
        if (window < 0) throw refused();
        requireOwned(root, window);
        return window;
    }

    private static AccessibilityNodeInfo requireVisibleInWindow(List<AccessibilityNodeInfo> nodes, int window, String label) {
        AccessibilityNodeInfo node = requireUniqueVisible(nodes, label);
        if (!sameWindow(node, window)) throw refused();
        return node;
    }

    private static void requireAbsent(List<AccessibilityNodeInfo> nodes,
                                      int window, String... labels) {
        for (AccessibilityNodeInfo node : nodes) {
            if (!sameWindow(node, window) || !node.isVisibleToUser() || node.isPassword() || node.isEditable())
                continue;
            for (String label : labels)
                if (AuthRuntimeProbe.label(node, label)) throw refused();
        }
    }

    private static boolean sameWindow(AccessibilityNodeInfo node, int window) {
        return node.getWindowId() == window && APP.equals(AuthRuntimeProbe.text(node.getPackageName()));
    }

    private static String dialogDigest(AccessibilityNodeInfo root, int window) {
        List<AccessibilityNodeInfo> children = new ArrayList<>();
        try {
            List<String> labels = new ArrayList<>();
            collectLabels(root, window, labels, children, 0);
            if (!labels.contains(TITLE)) return null;
            String digest = fieldValue(labels, "Review digest");
            if (!labels.contains(COPY_EFFECT)
                || !COPY_CHOICE.equals(fieldValue(labels, "Choice"))
                || !COPY_PATH.equals(fieldValue(labels, "Copy path"))
                || !"3".equals(fieldValue(labels, "Remote sequence"))
                || digest == null || !digest.matches("[0-9a-f]{64}")
                || labels.stream().filter(CONFIRM::equals).count() != 1) throw refused();
            return digest;
        } finally {
            recycle(children);
        }
    }

    private static void collectLabels(AccessibilityNodeInfo node, int window,
                                      List<String> labels, List<AccessibilityNodeInfo> children, int depth) {
        requireOwned(node, window);
        CharSequence value = node.getText();
        if (value != null && value.length() > 0) {
            // Keep positions without keeping account, endpoint, or document text.
            String label = value.length() <= 128 ? value.toString() : "";
            switch (label) {
                case TITLE:
                case CONFIRM:
                case COPY_EFFECT:
                case COPY_PATH:
                case "Choice":
                case COPY_CHOICE:
                case "Copy path":
                case "Remote sequence":
                case "Review digest":
                case "3":
                    labels.add(label);
                    break;
                default:
                    labels.add(label.matches("[0-9a-f]{64}") ? label : "<other>");
            }
        }
        for (int index = 0; index < node.getChildCount(); index++) {
            if (depth == MAX_PARENT_DEPTH || children.size() >= MAX_DIALOG_NODES - 1) throw refused();
            AccessibilityNodeInfo child = node.getChild(index);
            if (child == null) throw refused();
            children.add(child);
            collectLabels(child, window, labels, children, depth + 1);
        }
    }

    private static String fieldValue(List<String> labels, String field) {
        int position = labels.indexOf(field);
        return position >= 0 && position == labels.lastIndexOf(field) && position + 1 < labels.size()
            ? labels.get(position + 1) : null;
    }

    private static AccessibilityNodeInfo requireUniqueVisible(List<AccessibilityNodeInfo> nodes, String label) {
        if (nodes.isEmpty() || nodes.size() >= MAX_ACTIVE_NODES) throw refused();
        AccessibilityNodeInfo match = null;
        for (AccessibilityNodeInfo node : nodes) {
            if (!node.isVisibleToUser() || node.isPassword() || node.isEditable()
                || !APP.equals(AuthRuntimeProbe.text(node.getPackageName()))
                || !AuthRuntimeProbe.label(node, label)) continue;
            if (match != null) throw refused();
            match = node;
        }
        if (match == null) throw refused();
        return match;
    }

    private static void requireOwned(AccessibilityNodeInfo node, int window) {
        if (!sameWindow(node, window) || node.isPassword() || node.isEditable()) throw refused();
    }

    private static void recycle(List<AccessibilityNodeInfo> nodes) {
        for (AccessibilityNodeInfo node : nodes) node.recycle();
    }

    private static IllegalStateException refused() {
        return new IllegalStateException("Owned copy-path review not observed");
    }
}
