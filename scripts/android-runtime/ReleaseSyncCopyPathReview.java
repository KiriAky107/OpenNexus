package cc.kronecker.opennexus.testdriver;

import android.view.accessibility.AccessibilityNodeInfo;

import java.util.ArrayList;
import java.util.List;

/** Observes an already-open release review for the owned recreated-path fixture. */
final class ReleaseSyncCopyPathReview {
    private static final String WARNING = "The remote deletion applies to an older file. "
        + "A different local file now uses this path. A version at another path may still be kept.";
    private static final String TITLE = "Review sync conflict decision";
    private static final String CONFIRM = "Confirm this original content";
    private static final String COPY_EFFECT =
        "Save the local content at the chosen copy path, then remove the current file from the original path.";
    private static final String COPY_PATH = "notes/Résumé.md/part.md/nested-copy.md";
    private static final int MAX_DIALOG_NODES = 128;
    private static final int MAX_PARENT_DEPTH = 8;

    private ReleaseSyncCopyPathReview() {}

    static void observeRecreatedPath(ReleaseSyncRuntimeProbe probe) {
        List<AccessibilityNodeInfo> nodes = probe.nodes();
        try {
            requireUniqueVisible(probe, nodes, WARNING);
        } finally {
            recycle(nodes);
        }
    }

    static void observeFrozenCopy(ReleaseSyncRuntimeProbe probe) {
        List<AccessibilityNodeInfo> nodes = probe.nodes();
        List<AccessibilityNodeInfo> parents = new ArrayList<>();
        try {
            AccessibilityNodeInfo confirm = requireUniqueVisible(probe, nodes, CONFIRM);
            if (!confirm.isEnabled()) throw refused();

            AccessibilityNodeInfo parent = confirm;
            for (int depth = 0; depth < MAX_PARENT_DEPTH; depth++) {
                parent = parent.getParent();
                if (parent == null) break;
                parents.add(parent);
                requireOwned(probe, parent, confirm.getWindowId());
                if (matchesDialog(probe, parent, confirm)) return;
            }
            throw refused();
        } finally {
            recycle(parents);
            recycle(nodes);
        }
    }

    private static boolean matchesDialog(ReleaseSyncRuntimeProbe probe, AccessibilityNodeInfo root,
                                         AccessibilityNodeInfo confirm) {
        List<AccessibilityNodeInfo> children = new ArrayList<>();
        try {
            List<String> labels = new ArrayList<>();
            collectLabels(probe, root, confirm.getWindowId(), labels, children, 0);
            if (!labels.contains(TITLE)) return false;
            if (!labels.contains(COPY_EFFECT)
                || !fieldIs(labels, "Choice", "Save local copy and use remote")
                || !fieldIs(labels, "Copy path", COPY_PATH)
                || !fieldIs(labels, "Remote sequence", "3")
                || !fieldIs(labels, "Review digest", "<digest>")
                || labels.stream().filter(CONFIRM::equals).count() != 1) throw refused();
            return true;
        } finally {
            recycle(children);
        }
    }

    private static void collectLabels(ReleaseSyncRuntimeProbe probe, AccessibilityNodeInfo node, int window,
                                      List<String> labels, List<AccessibilityNodeInfo> children, int depth) {
        requireOwned(probe, node, window);
        CharSequence value = node.getText();
        if (value != null && value.length() > 0) {
            // Keep positions without keeping account, endpoint, or document text.
            String label = value.length() <= 128 ? value.toString() : "";
            labels.add(switch (label) {
                case TITLE, CONFIRM, COPY_EFFECT, COPY_PATH, "Choice", "Save local copy and use remote",
                    "Copy path", "Remote sequence", "Review digest", "3" -> label;
                default -> label.matches("[0-9a-f]{64}") ? "<digest>" : "<other>";
            });
        }
        for (int index = 0; index < node.getChildCount(); index++) {
            if (depth == MAX_PARENT_DEPTH || children.size() >= MAX_DIALOG_NODES - 1) throw refused();
            AccessibilityNodeInfo child = node.getChild(index);
            if (child == null) throw refused();
            children.add(child);
            collectLabels(probe, child, window, labels, children, depth + 1);
        }
    }

    private static boolean fieldIs(List<String> labels, String field, String expected) {
        int position = labels.indexOf(field);
        return position >= 0 && position == labels.lastIndexOf(field)
            && position + 1 < labels.size() && expected.equals(labels.get(position + 1));
    }

    private static AccessibilityNodeInfo requireUniqueVisible(ReleaseSyncRuntimeProbe probe,
            List<AccessibilityNodeInfo> nodes, String label) {
        if (nodes.isEmpty() || nodes.size() >= 2500) throw refused();
        AccessibilityNodeInfo match = null;
        for (AccessibilityNodeInfo node : nodes) {
            if (!node.isVisibleToUser() || node.isPassword() || node.isEditable()
                || !probe.APP.equals(AuthRuntimeProbe.text(node.getPackageName()))
                || !AuthRuntimeProbe.label(node, label)) continue;
            if (match != null) throw refused();
            match = node;
        }
        if (match == null) throw refused();
        return match;
    }

    private static void requireOwned(ReleaseSyncRuntimeProbe probe, AccessibilityNodeInfo node, int window) {
        probe.admitReviewPackage(node.getPackageName(), node.isPassword());
        if (node.getWindowId() != window || node.isEditable()) throw refused();
    }

    private static void recycle(List<AccessibilityNodeInfo> nodes) {
        for (AccessibilityNodeInfo node : nodes) node.recycle();
    }

    private static IllegalStateException refused() {
        return new IllegalStateException("Owned copy-path review not observed");
    }
}
