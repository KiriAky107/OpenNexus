package cc.kronecker.opennexus.testdriver;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.graphics.Bitmap;
import android.os.Bundle;
import android.os.Build;
import android.os.SystemClock;
import android.util.Log;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.KeyEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Predicate;
import java.io.File;
import java.io.FileOutputStream;
import android.content.ComponentName;
import android.content.Intent;
import org.json.JSONArray;
import org.json.JSONObject;

/** Separate test app drives the installed APK through Android accessibility and real touch events. */
public class RuntimeProbe extends Instrumentation {
    private final String APP;
    private final String NOTE;
    private final String CANVAS;
    private final boolean stableRelease;

    public RuntimeProbe() { this(false); }
    protected RuntimeProbe(boolean release) {
        stableRelease = release;
        APP = ReleaseScene.application(release);
        NOTE = ReleaseScene.note(release);
        CANVAS = ReleaseScene.canvas(release);
    }
    private static final String BODY = "# 原始 Markdown 😀\n\n离线正文 / original content\n";
    private static final String DRAFT = BODY + "未保存的恢复草稿 / recovered draft\n";
    private static final String NODE = "中文画布节点 😀 / original canvas text";
    private static final String RICH_TEXT = "共享富文本 😀 / native rich writing";
    private static final String RICH_IMAGE_TEXT = "Original rich picker image";
    private static final String IME_TEXT = "中文组合输入 😀";
    private static final String BACK_DRAFT = "# 系统返回键草稿 😀\nBack keeps the native draft before leaving.\n";
    private Bundle arguments;
    private UiAutomation ui;
    private final StringBuilder progress = new StringBuilder();
    private String waitingFor = "initialization";
    private boolean closedSyncRead;
    private String syncReadStage = "admission";
    private OriginalSyncImageDiagnostic imageDiagnostic;

    protected final String signedSyncReadStage() { return syncReadStage; }

    /** Fixed GUI only. The host owns the actual compositor command and PID binding. */
    protected final void holdSignedSyncImage() throws Exception {
        require(stableRelease && "cc.kronecker.opennexus".equals(APP), "Closed stable image identity required");
        closedSyncRead=true;syncReadStage="image-intent";
        File directory=getContext().getNoBackupFilesDir();
        String nonce=java.util.UUID.randomUUID().toString();
        writeImagePrivate(new File(directory,"owned-sync-image-intent.json"),new JSONObject()
            .put("phase",OriginalSyncImageRegion.PHASE).put("nonce",nonce).put("read_only",true).put("capture_by_driver",false));
        // Reuse file-drawer/title/Canvas helpers without widening either old entry.
        readSignedSyncPeer("release-sync-read-canvas");
        syncReadStage="image-geometry";
        imageDiagnostic=new OriginalSyncImageDiagnostic();
        try {
        int uid=getContext().getPackageManager().getApplicationInfo(APP,0).uid;
        OriginalSyncImageGate gate=new OriginalSyncImageGate();
        long until=SystemClock.elapsedRealtime()+25000,readyAt=0;OriginalSyncImageGate.Frame frame=null;
        do {
            OriginalSyncImageGate.Frame observed=ownedImageFrame(uid);long now=SystemClock.elapsedRealtime();
            if(gate.observe(observed,now)) {frame=gate.publish(now);readyAt=now;break;}
            SystemClock.sleep(50);
        }while(SystemClock.elapsedRealtime()<until);
        require(frame!=null,"Owned image geometry not observed; no capture requested");
        File finish=new File(directory,"owned-sync-image-"+nonce+".finish");
        require(!finish.exists() && !java.nio.file.Files.isSymbolicLink(finish.toPath()),"Original image finish already exists");
        JSONObject ready=new JSONObject().put("nonce",nonce).put("phase",OriginalSyncImageRegion.PHASE).put("package",APP)
            .put("uid",frame.uid).put("window",frame.window).put("display",frame.display)
            .put("screen",new JSONArray(frame.screen())).put("canvas",new JSONArray(frame.canvas())).put("image",new JSONArray(frame.image()))
            .put("elapsed_ms",readyAt).put("stable_ms",gate.stableMillis()).put("title_verified",true)
            .put("exact_image_alt",ReleaseSyncReadScene.ASSET).put("visible_unobscured",true).put("no_keyboard",true);
        syncReadStage="image-ready";writeImagePrivate(new File(directory,"owned-sync-image-ready.json"),ready);
        Bundle signal=new Bundle();signal.putString("owned_image_ready",nonce);sendStatus(0,signal);
        syncReadStage="image-held";
        gate.hold(()->ownedImageFrame(uid),SystemClock::elapsedRealtime,SystemClock::sleep,()->OriginalAuthSignal.complete(finish));
        syncReadStage="image-complete";
        } finally {
            emitImageDiagnostic(imageDiagnostic.summary());
            emitImageDiagnostic(imageDiagnostic.overlapSummary());
            emitImageDiagnostic(imageDiagnostic.contextSummary());
        }
    }
    private void emitImageDiagnostic(String line) {
        if(line==null)return;
        Bundle value=new Bundle();value.putString("stream",line+"\n");sendStatus(0,value);
    }
    private OriginalSyncImageGate.Frame imageUnknown(OriginalSyncImageDiagnostic.Guard guard,int titles,int images) {
        emitImageDiagnostic(imageDiagnostic.observe(guard,titles,images));return null;
    }
    private void writeImagePrivate(File file,JSONObject value) throws Exception {
        require(!java.nio.file.Files.isSymbolicLink(file.toPath()) && file.createNewFile(),"Original image intent not replayable");
        try(FileOutputStream output=new FileOutputStream(file)) {
            output.write(value.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8));output.getFD().sync();
        }
    }
    private OriginalSyncImageGate.Frame ownedImageFrame(int uid) {
        try {
            AccessibilityNodeInfo root=ui.getRootInActiveWindow();
            if(root==null || !APP.equals(string(root.getPackageName())))return imageUnknown(OriginalSyncImageDiagnostic.Guard.ACTIVE_ROOT,-1,-1);
            int windowId=root.getWindowId();List<AccessibilityWindowInfo> windows=ui.getWindows();
            AccessibilityWindowInfo own=null;int ownCount=0;
            for(AccessibilityWindowInfo window:windows) {
                if(window.getType()==AccessibilityWindowInfo.TYPE_INPUT_METHOD)return imageUnknown(OriginalSyncImageDiagnostic.Guard.KEYBOARD,-1,-1);
                if(window.getId()==windowId) {own=window;ownCount++;}
            }
            if(ownCount!=1 || own==null || own.getType()!=AccessibilityWindowInfo.TYPE_APPLICATION
                || !own.isActive() || !own.isFocused() || own.getDisplayId()!=0)return imageUnknown(OriginalSyncImageDiagnostic.Guard.WINDOW,-1,-1);
            List<AccessibilityNodeInfo> observed=nodes();AccessibilityNodeInfo image=null;int images=0,titles=0;
            for(AccessibilityNodeInfo node:observed)if(node.isVisibleToUser() && node.isPassword())return imageUnknown(OriginalSyncImageDiagnostic.Guard.PASSWORD,-1,-1);
            for(AccessibilityNodeInfo node:observed)if(APP.equals(string(node.getPackageName())) && node.isVisibleToUser()
                && node.getWindowId()==windowId) {
                if(!node.isClickable() && label(node,ReleaseSyncReadScene.path("release-sync-read-canvas"),false) && titleBarControl(node))titles++;
                if(OriginalSyncImageGate.imageIdentity(string(node.getPackageName()),string(node.getClassName()),
                    label(node,ReleaseSyncReadScene.ASSET,false),node.getWindowId(),windowId,node.isVisibleToUser(),
                    node.isEditable(),node.isPassword(),within(node,"Free canvas"))) {images++;image=node;}
            }
            if(titles!=1 || images!=1)return imageUnknown(OriginalSyncImageDiagnostic.Guard.TITLE_IMAGE,titles,images);
            AccessibilityNodeInfo canvas=image;
            for(int depth=0;canvas!=null && depth<32 && !label(canvas,"Free canvas",false);depth++)canvas=canvas.getParent();
            if(canvas==null || !APP.equals(string(canvas.getPackageName())) || !canvas.isVisibleToUser())return imageUnknown(OriginalSyncImageDiagnostic.Guard.CANVAS,titles,images);
            Rect imageRect=new Rect(),canvasRect=new Rect(),windowRect=new Rect();
            image.getBoundsInScreen(imageRect);canvas.getBoundsInScreen(canvasRect);own.getBoundsInScreen(windowRect);
            if(imageRect.isEmpty() || !windowRect.contains(imageRect))return imageUnknown(OriginalSyncImageDiagnostic.Guard.IMAGE_IN_WINDOW,titles,images);
            if(visibleFilePanel())return imageUnknown(OriginalSyncImageDiagnostic.Guard.FILE_PANEL,titles,images);
            for(AccessibilityNodeInfo node:observed)if(node.isVisibleToUser() && node.getWindowId()==windowId) {
                if(node.isPassword())return imageUnknown(OriginalSyncImageDiagnostic.Guard.PASSWORD,-1,-1);
                boolean ancestor=false;AccessibilityNodeInfo parent=image;
                for(int depth=0;parent!=null && depth<64;depth++,parent=parent.getParent())if(node.equals(parent)){ancestor=true;break;}
                Rect bounds=new Rect();node.getBoundsInScreen(bounds);
                // The fixed peer Canvas has no edges. Its named, empty SVG
                // container is transparent; any edge/control/text remains a blocker.
                boolean emptyConnections=APP.equals(string(node.getPackageName())) && "android.widget.Image".equals(string(node.getClassName()))
                    && label(node,"Node connections",false) && within(node,"Free canvas");
                if(OriginalSyncImageGate.occluded(node.isVisibleToUser(),Rect.intersects(imageRect,bounds),ancestor,emptyConnections)) {
                    emitImageDiagnostic(imageDiagnostic.overlap(imageOverlapKind(node,image),node.isClickable(),node.isEditable(),node.getChildCount()));
                    emitImageDiagnostic(imageDiagnostic.context(imageContainerRole(node),OriginalSyncImageDiagnostic.context(new ImageAncestor(node,windowId))));
                    return imageUnknown(OriginalSyncImageDiagnostic.Guard.CONTENT_OVERLAP,titles,images);
                }
            }
            for(AccessibilityWindowInfo other:windows)if(other.getId()!=windowId && other.getDisplayId()==0 && other.getLayer()>=own.getLayer()) {
                Rect bounds=new Rect();other.getBoundsInScreen(bounds);if(Rect.intersects(imageRect,bounds))return imageUnknown(OriginalSyncImageDiagnostic.Guard.WINDOW_OVERLAP,titles,images);
            }
            android.view.WindowManager manager=(android.view.WindowManager)getContext().getSystemService(android.content.Context.WINDOW_SERVICE);
            android.view.Display display=manager.getDefaultDisplay();if(display==null || display.getDisplayId()!=0)return imageUnknown(OriginalSyncImageDiagnostic.Guard.DISPLAY,titles,images);
            android.graphics.Point size=new android.graphics.Point();display.getRealSize(size);
            OriginalSyncImageGate.Frame frame;
            try { frame=new OriginalSyncImageGate.Frame(uid,windowId,0,new int[]{0,0,size.x,size.y},
                new int[]{canvasRect.left,canvasRect.top,canvasRect.right,canvasRect.bottom},
                new int[]{imageRect.left,imageRect.top,imageRect.right,imageRect.bottom});
            }catch(IllegalStateException invalid){return imageUnknown(OriginalSyncImageDiagnostic.Guard.REGION,titles,images);}
            emitImageDiagnostic(imageDiagnostic.observe(OriginalSyncImageDiagnostic.Guard.FRAME_CANDIDATE,titles,images));return frame;
        }catch(Exception unavailable) { return imageUnknown(OriginalSyncImageDiagnostic.Guard.UNAVAILABLE,-1,-1); } // No raw exception or input fallback.
    }

    /** Read-only closed ancestry facts, consulted only after overlap rejection. */
    private final class ImageAncestor implements OriginalSyncImageDiagnostic.Ancestor {
        private final AccessibilityNodeInfo node;private final int window;
        ImageAncestor(AccessibilityNodeInfo node,int window){this.node=node;this.window=window;}
        public boolean sameOwnerWindow(){return APP.equals(string(node.getPackageName())) && node.getWindowId()==window;}
        public boolean password(){return node.isPassword();}
        public OriginalSyncImageDiagnostic.Anchor fixedAnchor() {
            if(label(node,"Node connections",false))return OriginalSyncImageDiagnostic.Anchor.CONNECTIONS;
            if(label(node,"Free canvas",false))return OriginalSyncImageDiagnostic.Anchor.CANVAS;
            if(label(node,"file: "+ReleaseSyncReadScene.ASSET,false))return OriginalSyncImageDiagnostic.Anchor.IMAGE_REFERENCE;
            if(label(node,"text: "+ReleaseSyncReadScene.CANVAS_TEXT,false))return OriginalSyncImageDiagnostic.Anchor.PEER_TEXT;
            if(label(node,ReleaseSyncReadScene.path("release-sync-read-canvas"),false))return OriginalSyncImageDiagnostic.Anchor.TITLE;
            return OriginalSyncImageDiagnostic.Anchor.NONE;
        }
        public OriginalSyncImageDiagnostic.Ancestor parent() {
            AccessibilityNodeInfo parent=node.getParent();return parent==null?null:new ImageAncestor(parent,window);
        }
    }
    private OriginalSyncImageDiagnostic.ContainerRole imageContainerRole(AccessibilityNodeInfo node) {
        String role=string(node.getClassName());
        if("android.view.View".equals(role))return OriginalSyncImageDiagnostic.ContainerRole.VIEW;
        if("android.view.ViewGroup".equals(role))return OriginalSyncImageDiagnostic.ContainerRole.VIEW_GROUP;
        if("android.webkit.WebView".equals(role))return OriginalSyncImageDiagnostic.ContainerRole.WEB_VIEW;
        return OriginalSyncImageDiagnostic.ContainerRole.OTHER;
    }

    /** Classify only the first already-rejected overlap; never exempts a node. */
    private OriginalSyncImageDiagnostic.Overlap imageOverlapKind(AccessibilityNodeInfo node,AccessibilityNodeInfo image) {
        if(!APP.equals(string(node.getPackageName())))return OriginalSyncImageDiagnostic.Overlap.OTHER_PACKAGE;
        AccessibilityNodeInfo parent=node.getParent();
        for(int depth=0;parent!=null && depth<64;depth++,parent=parent.getParent())
            if(parent.equals(image))return OriginalSyncImageDiagnostic.Overlap.IMAGE_DESCENDANT;
        if(label(node,"file: "+ReleaseSyncReadScene.ASSET,false))return OriginalSyncImageDiagnostic.Overlap.IMAGE_REFERENCE;
        if(label(node,"text: "+ReleaseSyncReadScene.CANVAS_TEXT,false))return OriginalSyncImageDiagnostic.Overlap.PEER_TEXT;
        if(label(node,"Node connections",false))return OriginalSyncImageDiagnostic.Overlap.CONNECTIONS;
        if(label(node,"Free canvas",false))return OriginalSyncImageDiagnostic.Overlap.CANVAS_LABEL;
        if(label(node,ReleaseSyncReadScene.path("release-sync-read-canvas"),false))return OriginalSyncImageDiagnostic.Overlap.CANVAS_TITLE;
        String role=string(node.getClassName());
        if("android.widget.Image".equals(role))return OriginalSyncImageDiagnostic.Overlap.OTHER_IMAGE;
        if("android.widget.TextView".equals(role))return OriginalSyncImageDiagnostic.Overlap.OTHER_TEXT;
        if("android.widget.Button".equals(role))return OriginalSyncImageDiagnostic.Overlap.OTHER_BUTTON;
        if("android.widget.EditText".equals(role))return OriginalSyncImageDiagnostic.Overlap.OTHER_EDITABLE;
        if("android.view.View".equals(role) || "android.view.ViewGroup".equals(role) || "android.webkit.WebView".equals(role))
            return OriginalSyncImageDiagnostic.Overlap.OTHER_CONTAINER;
        return OriginalSyncImageDiagnostic.Overlap.OTHER_OWNED;
    }

    /** Read only these fixed peer documents through existing production GUI helpers. */
    protected final String readSignedSyncPeer(String phase) {
        require(stableRelease && "cc.kronecker.opennexus".equals(APP) && ReleaseSyncReadScene.allowed(phase),
            "Closed stable peer read required before UI");
        closedSyncRead = true;
        syncReadStage = "initialize";
        ui = getUiAutomation();
        AccessibilityServiceInfo info = ui.getServiceInfo();
        info.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS | AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
        ui.setServiceInfo(info);
        syncReadStage = "open";
        open(ReleaseSyncReadScene.path(phase));
        if ("release-sync-read-markdown".equals(phase)) {
            syncReadStage = "markdown-body";
            waitNode(node -> APP.equals(string(node.getPackageName())) && node.isEditable()
                && label(node, "Markdown note body", false)
                && ReleaseSyncReadScene.markdownMatches(string(node.getText())), "fixed peer Markdown display");
        } else {
            syncReadStage = "canvas-text";
            // Observe the exact nodes, without selecting, editing or importing.
            waitNode(node -> APP.equals(string(node.getPackageName())) && !node.isEditable()
                && label(node, "text: " + ReleaseSyncReadScene.CANVAS_TEXT, false)
                && within(node, "Free canvas"), "fixed peer Canvas text");
            syncReadStage = "canvas-reference";
            waitNode(node -> APP.equals(string(node.getPackageName())) && !node.isEditable()
                && label(node, "file: " + ReleaseSyncReadScene.ASSET, false)
                && within(node, "Free canvas"), "fixed peer Canvas attachment reference");
        }
        syncReadStage = "complete";
        // An accessibility reference is deliberately not PNG decode evidence.
        return "OPENNEXUS_RELEASE_SYNC_READ_OBSERVED phase=" + phase
            + " title=1 markdown_body=" + ("release-sync-read-markdown".equals(phase)?1:0)
            + " canvas_text_and_reference=" + ("release-sync-read-canvas".equals(phase)?1:0)
            + " no_save=1 no_text_input=1 no_image_import=1 decoded_image_verified=0\n";
    }

    @Override public void onCreate(Bundle args) { super.onCreate(args); arguments = args; start(); }

    /** Opt-in closed output for the dedicated preconfig quota Note producer. */
    protected String privatePhaseNamespace() { return null; }
    protected static final String PRIVATE_QUOTA_SEED_NAMESPACE = "SIGNED_QUOTA_SEED";
    protected static final String PRIVATE_QUOTA_SEED_OK =
        "OPENNEXUS_SIGNED_QUOTA_SEED_UI note_Save_UI_observed=true raw_UI_recorded=false native_original_state_verified=false\n"
        + "OPENNEXUS_SIGNED_QUOTA_SEED_PHASE_OK markdown\n";
    protected static final String PRIVATE_QUOTA_SEED_FAILED =
        "OPENNEXUS_SIGNED_QUOTA_SEED_PHASE_FAILED raw_UI_recorded=false native_original_state_verified=false\n";

    @Override public void onStart() {
        Bundle result = new Bundle();
        final String privateNamespace = privatePhaseNamespace();
        final boolean copyPath = ReleaseSyncCopyPathLocalRuntimeProbe.NAMESPACE.equals(privateNamespace);
        try {
            if (privateNamespace != null) {
                require(stableRelease && "cc.kronecker.opennexus".equals(APP)
                    && arguments != null && arguments.size() == 1, "Private phase scope refused");
                Object wanted = arguments.get("phase");
                require(copyPath ? ReleaseSyncCopyPathLocalRuntimeProbe.allowed(wanted)
                    : PRIVATE_QUOTA_SEED_NAMESPACE.equals(privateNamespace) && "markdown".equals(wanted),
                    "Private phase refused");
            }
            ui = getUiAutomation();
            AccessibilityServiceInfo info = ui.getServiceInfo();
            info.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                | AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
            ui.setServiceInfo(info);
            String phase = arguments.getString("phase", "");
            require(ReleaseScene.identityMatches(stableRelease, phase), "Release phase requires the fixed stable driver identity");
            CompositionIme.attach(getContext(), APP);
            switch (phase) {
                case ReleaseSyncCopyPathLocalRuntimeProbe.DELETE:
                case ReleaseSyncCopyPathLocalRuntimeProbe.MOVE:
                    require(copyPath, "Copy-path phase is driver-private");
                    copyPathLocalEdit(ReleaseSyncCopyPathLocalRuntimeProbe.DELETE.equals(phase));
                    break;
                case "motion-seed": case "motion-open": case "motion-move": case "motion-resize":
                case "motion-pan": case "motion-pinch": case "motion-cancel": case "motion-takeover":
                case "motion-background": case "motion-cold": case "motion-inspector":
                    originalCanvasMotion(phase); break;
                case "view-seed": case "view-open": case "view-pan": case "view-pinch":
                case "view-cancel": case "view-takeover": case "view-background": case "view-cold": case "view-inspector":
                    originalCanvasMotion(phase); break;
                case "files-md-seed":
                case "files-md-seed-renamed":
                case "files-md-rename-old":
                case "files-md-reject-old":
                case "files-md-cancel-old":
                case "files-md-reopen":
                case "files-md-rename-new":
                case "files-md-rename-apply":
                case "files-md-renamed-cold":
                case "files-md-delete-cancel-preview":
                case "files-md-delete-cancel":
                case "files-md-delete-preview":
                case "files-md-delete-apply":
                case "files-md-deleted-cold":
                case "files-canvas-seed":
                case "files-canvas-seed-renamed":
                case "files-canvas-rename-old":
                case "files-canvas-reject-old":
                case "files-canvas-cancel-old":
                case "files-canvas-reopen":
                case "files-canvas-rename-new":
                case "files-canvas-rename-apply":
                case "files-canvas-renamed-cold":
                case "files-canvas-delete-cancel-preview":
                case "files-canvas-delete-cancel":
                case "files-canvas-delete-preview":
                case "files-canvas-delete-apply":
                case "files-canvas-deleted-cold":
                    localFileActions(phase); break;
                case "search-seed-original":
                case "search-seed-control":
                case "search-browse":
                case "search-query-0":
                case "search-query-1":
                case "search-query-2":
                case "search-query-3":
                case "search-query-4":
                case "search-query-5":
                case "search-open":
                    originalNoteSearch(phase); break;
                case "graph-seed": case "graph-open": case "graph-add-text":
                case "graph-add-file": case "graph-add-link": case "graph-add-group":
                case "graph-connect": case "graph-edge-label": case "graph-copy":
                case "graph-duplicate": case "graph-undo-duplicate": case "graph-paste":
                case "graph-undo": case "graph-redo": case "graph-delete":
                case "graph-undo-delete": case "graph-redo-delete": case "graph-fit": case "graph-cold":
                    originalCanvasGraph(phase); break;
                case "limits-seed": case "limits-list": case "limits-md": case "limits-md-over":
                case "limits-canvas-over-md": case "limits-canvas": case "limits-canvas-over": case "limits-cold":
                    originalDocumentLimits(phase); break;
                case "storage-init": case "atomic-init": waitLabel("Start writing"); break;
                case "properties-seed": case "properties-open": case "properties-text": case "properties-group":
                case "properties-link": case "properties-file": case "properties-edge": case "properties-cold":
                    remainingCanvasProperties(phase); break;
                case "reference-md-target-seed":
                case "reference-canvas-target-seed":
                case "reference-md-source-seed":
                case "reference-canvas-source-seed":
                case "reference-baseline":
                case "reference-md-draft":
                case "reference-md-cancel":
                case "reference-md-note":
                case "reference-md-return":
                case "reference-md-canvas":
                case "reference-canvas-note":
                case "reference-canvas-canvas":
                case "reference-missing":
                case "reference-unsupported":
                case "reference-cold":
                    originalLocalReference(phase); break;
                case "external-md-seed": case "external-canvas-seed": case "external-baseline":
                case "external-draft": case "external-cancel": case "external-md-open":
                case "external-canvas-open": case "external-cold":
                    originalExternalReference(phase);break;
                case "external-domain-before": case "external-domain-after":
                case "external-domain-cleanup-before": case "external-domain-cleanup-after":
                    originalExternalDomain(phase.substring("external-domain-".length()));break;
                case "candidate-locale-seed": create("New canvas",CANVAS);save();break;
                case "candidate-locale-open": open(CANVAS);waitLabel("Free canvas");break;
                case "candidate-language-en": case "candidate-language-zh":
                case "candidate-language-return": case "candidate-language-cold":
                    candidateLanguageRead(phase); break;
                case "canvas-storage-init": waitLabel("Start writing"); break;
                case "canvas-storage-seed": case "canvas-storage-edit": case "canvas-storage-fail":
                case "canvas-storage-check": case "canvas-storage-retry": case "canvas-storage-cold":
                    canvasStorageRecovery(phase); break;
                case "atomic-seed": case "atomic-edit": case "atomic-save": case "atomic-cold":
                    originalAtomicWrite(phase); break;
                case "storage-seed":
                case "storage-fail":
                case "storage-check":
                case "storage-retry":
                case "storage-cold":
                    storageRecovery(phase); break;
                case "performance-create": longNote(false); break;
                case "performance-reopen": longNote(true); break;
                case "theme-dark": selectTheme("System", "Dark"); break;
                case "theme-light": selectTheme("Dark", "Light"); break;
                case "theme-sepia": selectTheme("Light", "Sepia"); break;
                case "theme-system": selectTheme("Sepia", "System"); break;
                case "theme-diagnostic-dark": selectTheme("System", "Dark", false); break;
                case "theme-diagnostic-reset": selectTheme("Dark", "System"); break;
                case "auth-read":
                    clickTitleBar("Settings");
                    click("Sync account", false);
                    waitLabel("Server connection and sign-in");
                    waitNode(node -> APP.equals(string(node.getPackageName())) && node.isEditable()
                        && node.isPassword() && string(node.getText()).isEmpty(), "empty password in the shared connection form");
                    readonlyAuthStatus();
                    progress.append("auth: native current/profile read, no sign-in or credentials entered\n");
                    pressBack();
                    waitLabel("Start writing");
                    break;
                case "release-upgrade-read":
                    require(stableRelease, "Stable release driver required before any product input");
                    open(CANVAS);
                    waitLabel(NODE);
                    pressBack();
                    waitNotesLanding();
                    clickMenu("Main navigation");
                    click("Recover drafts", false);
                    click(NOTE, true);
                    waitNode(node -> APP.equals(string(node.getPackageName())) && node.isEditable()
                        && label(node, "Markdown note body", false)
                        && string(node.getText()).contains("未保存的恢复草稿"), "original release unconfirmed draft after package update");
                    progress.append("release: original Canvas and unconfirmed Markdown draft read; no Save or original write\n");
                    break;
                case "pair-note-reopen":
                case "pair-note-return":
                case "pair-canvas-reopen":
                case "pair-canvas-return":
                    originalProductPairPhase(phase);
                    break;
                case "markdown":
                    create("New note", NOTE);
                    inputText(noteBody(), BODY);
                    save();
                    break;
                case "rich-markdown":
                    create("New note", "runtime-rich.md");
                    click("Writing", false);
                    AccessibilityNodeInfo rich = richBody();
                    for (AccessibilityNodeInfo node : nodes())
                        require(!node.isVisibleToUser() || !APP.equals(string(node.getPackageName()))
                            || !label(node, "Markdown formatting toolbar", false), "Phone formatting must start collapsed");
                    inputText(rich, RICH_TEXT);
                    rich = richBody();
                    setSelection(rich, 0, RICH_TEXT.length());
                    click("Format", false);
                    clickFormatting("Bold");
                    waitLabel("Draft kept on this device");
                    save();
                    break;
                case "rich-reopen":
                    open("runtime-rich.md");
                    require(string(noteBody().getText()).contains(RICH_TEXT), "Original rich Markdown missing after cold launch");
                    break;
                case "tablet-portrait":
                    open("runtime-rich.md");
                    click("Writing", false);
                    waitNode(node -> APP.equals(string(node.getPackageName())) && label(node,"Markdown note body",false)
                        && string(node.getText()).contains(RICH_TEXT), "original rendered tablet document");
                    click("Format", false);
                    waitLabel("Markdown formatting toolbar");
                    settleUi();
                    break;
                case "tablet-landscape":
                    // Same process, editor and expanded formatting panel after
                    // a real owned display configuration change; no text input.
                    waitNode(node -> APP.equals(string(node.getPackageName())) && label(node,"Markdown note body",false)
                        && string(node.getText()).contains(RICH_TEXT), "same original document after tablet rotation");
                    waitLabel("Markdown formatting toolbar");
                    settleUi();
                    break;
                case "tablet-seed":
                    // Independent layout fixture entered through the real
                    // source editor. This does not claim rich text input passed.
                    create("New note", "runtime-rich.md");
                    inputText(noteBody(), "**" + RICH_TEXT + "**\n");
                    save();
                    break;
                case "rich-image":
                    create("New note", "runtime-rich-image.md");
                    click("Writing", false);
                    if ("yes".equals(arguments.getString("image_checkpoint")))
                        awaitImageObservation("rich-image", "editor");
                    inputText(richBody(), RICH_IMAGE_TEXT);
                    setSelection(richBody(), RICH_IMAGE_TEXT.length(), RICH_IMAGE_TEXT.length());
                    hideKeyboard();
                    clickMenu("More actions");
                    click("Add image", false);
                    chooseOriginalImage();
                    waitLabel("Draft kept on this device");
                    beforeImageSave("rich-image");
                    save();
                    break;
                case "rich-image-reopen":
                    open("runtime-rich-image.md");
                    require(string(noteBody().getText()).contains("![](attachments/"), "Original rich image reference missing after cold launch");
                    break;
                case "draft":
                    open(NOTE);
                    require(string(noteBody().getText()).contains("离线正文"), "Original note text missing");
                    inputText(noteBody(), DRAFT);
                    waitLabel("Draft kept on this device");
                    break;
                case "recover":
                    clickMenu("Main navigation");
                    click("Recover drafts", false);
                    click(NOTE, true);
                    require(string(noteBody().getText()).contains("未保存的恢复草稿"), "Recovered draft text missing");
                    save();
                    break;
                case "ime-seed":
                    // Fresh narrow-scope fixture, not previous recovery acceptance.
                    create("New note", NOTE);
                    inputText(noteBody(), DRAFT);
                    save();
                    break;
                case "ime-compose":
                    open(NOTE);
                    activateNoteBody();
                    CompositionIme.awaitTarget(APP);
                    CompositionIme.selectEnd(APP, DRAFT.length());
                    progress.append("IME: original InputConnection, composing pinyin\n");
                    CompositionIme.compose(APP, "zhongwen");
                    waitLabel("Composing text…");
                    waitNode(node -> label(node, "Save", false) && !node.isEnabled(), "Save disabled during original IME composition");
                    CompositionIme.compose(APP, IME_TEXT);
                    // Android WebView can expose the current EditContext
                    // candidate as a visible child TextView while the editable
                    // root still reports only the committed document. Scope
                    // the observation to that actual named editor, never a
                    // global label, and keep Save disabled until confirmation.
                    waitNode(node -> editorContainsText(node, IME_TEXT), "unconfirmed Chinese composition inside the owned editor");
                    waitLabel("Composing text…");
                    progress.append("IME: confirm Chinese candidate\n");
                    CompositionIme.confirm(APP);
                    waitLabel("Draft kept on this device");
                    hideKeyboard();
                    save();
                    break;
                case "ime-recover":
                    open(NOTE);
                    require(string(noteBody().getText()).contains(IME_TEXT), "Confirmed IME text did not survive process termination");
                    break;
                case "peer-reopen":
                    open("peer-note.md");
                    waitNode(node -> APP.equals(string(node.getPackageName())) && node.isEditable()
                        && label(node,"Markdown note body",false)
                        && OriginalMarkdownAccessibility.matches(string(node.getText()),
                            "# 来自独立 HTTP 客户端 😀\n\n保持 Markdown 原文。\n"),
                        "actual original Markdown source presentation (native bytes checked independently)");
                    break;
                case "peer-media-reopen":
                    open("peer.canvas");
                    waitNode(node -> APP.equals(string(node.getPackageName()))
                        && (string(node.getText()).contains("从独立客户端同步的画布 😀")
                            || string(node.getContentDescription()).contains("从独立客户端同步的画布 😀")),
                        "actual incoming original Canvas text after cold launch");
                    waitOriginalImageNode();
                    break;
                case "conflict-local-save":
                    open(NOTE);
                    require(OriginalMarkdownAccessibility.matches(string(noteBody().getText()),DRAFT),"Original uploaded source changed before local edit");
                    inputText(noteBody(),OriginalConflictScenario.LOCAL);
                    save();
                    break;
                case "conflict-dirty-draft":
                    open(NOTE);
                    require(OriginalMarkdownAccessibility.matches(string(noteBody().getText()),OriginalConflictScenario.LOCAL),"Saved local conflict source changed");
                    inputText(noteBody(),OriginalConflictScenario.DIRTY);
                    waitLabel("Draft kept on this device");hideKeyboard();pressBack();waitNotesLanding();
                    break;
                case "conflict-draft-reopen":
                    open(NOTE);
                    waitNode(node->node.isEditable() && label(node,"Markdown note body",false)
                        && OriginalMarkdownAccessibility.matches(string(node.getText()),OriginalConflictScenario.DIRTY),
                        "original dirty draft after reviewed incoming conflict and cold launch");
                    break;
                case "back-draft":
                    create("New note", "runtime-back.md");
                    inputText(noteBody(), BACK_DRAFT);
                    hideKeyboard();
                    pressBack();
                    waitNotesLanding();
                    break;
                case "back-recover":
                    clickMenu("Main navigation");
                    click("Recover drafts", false);
                    click("runtime-back.md", true);
                    require(string(noteBody().getText()).contains("系统返回键草稿"), "Back draft did not survive process termination");
                    hideKeyboard();
                    pressBack();
                    // Closing the recovered editor returns to its drafts tab.
                    // New note exists on both that tab and the notes landing;
                    // it cannot prove that the next Back backgrounds the app.
                    waitNode(node -> APP.equals(string(node.getPackageName())) && node.isClickable()
                        && label(node, "runtime-back.md", true), "original recovered draft row after closing its editor");
                    progress.append("Back transition: recovered editor -> original drafts list\n");
                    pressBack();
                    waitNotesLanding();
                    progress.append("Back transition: drafts list -> notes landing\n");
                    pressBack();
                    waitNode(node -> node.getParent() == null && !string(node.getPackageName()).isEmpty()
                        && !APP.equals(string(node.getPackageName()))
                        && !getContext().getPackageName().equals(string(node.getPackageName())),
                        "foreign active root after Back from the verified notes landing");
                    break;
                case "canvas":
                    create("New canvas", CANVAS);
                    click("Text", false);
                    setText(editable("New text"), NODE);
                    click("Collapse right sidebar", false);
                    save();
                    break;
                case "canvas-tools-seed":
                    create("New canvas", CANVAS);
                    click("Text", false);
                    setText(editable("New text"), NODE);
                    click("Collapse right sidebar", false);
                    save();
                    break;
                case "canvas-tools-phone-open":
                    open(CANVAS);
                    canvasToolsState(true, false);
                    showCanvasTools();
                    break;
                case "canvas-tools-phone-menu":
                    clickMenu("More canvas actions");
                    waitLabel("Copy");
                    break;
                case "canvas-tools-phone-back-menu":
                    pressBack();
                    canvasToolsState(true, true);
                    require(!visibleLabel("Copy"), "Back did not close only the nested Canvas menu");
                    break;
                case "canvas-tools-phone-back-panel":
                    pressBack();
                    canvasToolsState(true, false);
                    waitLabel("Free canvas");
                    break;
                case "canvas-tools-dark":
                    pressBack();
                    waitNotesLanding();
                    selectTheme("System", "Dark");
                    open(CANVAS);
                    showCanvasTools();
                    break;
                case "canvas-tools-light":
                    pressBack();
                    canvasToolsState(true, false);
                    pressBack();
                    waitNotesLanding();
                    selectTheme("Dark", "Light");
                    open(CANVAS);
                    showCanvasTools();
                    break;
                case "canvas-tools-tablet-open-800":
                    // Establish the original document after the initial owned
                    // density configuration and a deliberate cold launch.
                    open(CANVAS);
                    canvasToolsState(false, true);
                    waitLabel("Free canvas");
                    settleUi();
                    break;
                case "canvas-tools-tablet-800":
                case "canvas-tools-tablet-1280":
                    canvasToolsState(false, true);
                    waitLabel("Free canvas");
                    settleUi();
                    break;
                case "canvas-drag":
                case "canvas-cancel":
                    open(CANVAS);
                    Rect box = new Rect();
                    waitNode(node -> label(node, NODE, false)).getBoundsInScreen(box);
                    drag(box.centerX(), box.centerY(), box.centerX() + 70, box.centerY() + 45,
                        phase.equals("canvas-cancel"));
                    if (phase.equals("canvas-drag")) save();
                    else { SystemClock.sleep(600); waitLabel("Saved"); }
                    break;
                case "markdown-image":
                case "release-image-markdown":
                    create("New note", ReleaseScene.imageNote(stableRelease));
                    inputText(noteBody(), "# Original picker image\n");
                    hideKeyboard();
                    clickMenu("More actions");
                    click("Add image", false);
                    chooseOriginalImage();
                    waitNode(node -> node.isEditable() && string(node.getText()).contains("![](attachments/"), "applied original Markdown image reference");
                    waitLabel("Draft kept on this device");
                    save();
                    break;
                case "markdown-image-reopen":
                case "release-image-markdown-reopen":
                    open(ReleaseScene.imageNote(stableRelease));
                    require(string(noteBody().getText()).contains("![](attachments/"), "System-selected original image reference missing after cold launch");
                    hideKeyboard();
                    clickMenu("More actions");
                    click("Read preview", false);
                    break;
                case "canvas-image":
                case "release-image-canvas":
                    create("New canvas", ReleaseScene.imageCanvas(stableRelease));
                    clickMenu("More canvas actions");
                    click("Import original image", false);
                    chooseOriginalImage();
                    waitOriginalImageNode();
                    waitLabel("Draft kept on this device");
                    beforeImageSave("canvas-image");
                    save();
                    break;
                case "canvas-image-reopen":
                case "release-image-canvas-reopen":
                    open(ReleaseScene.imageCanvas(stableRelease));
                    waitOriginalImageNode();
                    break;
                case "export":
                case "release-content-export":
                    localDocumentAction("Export saved content");
                    click("Prepare content snapshot", false);
                    click("Choose save location", false);
                    // DocumentsUI is Android's real ACTION_CREATE_DOCUMENT destination picker.
                    AccessibilityNodeInfo save = waitNode(node -> !APP.equals(string(node.getPackageName()))
                        && string(node.getPackageName()).contains("documentsui")
                        && string(node.getText()).equalsIgnoreCase("save") && node.isEnabled());
                    activate(save);
                    waitLabel("Saved file bytes verified");
                    break;
                default: throw new IllegalStateException("Unknown runtime phase: " + phase);
            }
            result.putString("stream", privateNamespace == null
                ? progress + "OPENNEXUS_RUNTIME_PHASE_OK " + phase + "\n"
                : copyPath ? ReleaseSyncCopyPathLocalRuntimeProbe.OK : PRIVATE_QUOTA_SEED_OK);
            result.putString("phase", phase);
            finish(0, result);
        } catch (Throwable error) {
            result.putString("stream", privateNamespace == null
                ? progress + "OPENNEXUS_RUNTIME_FAILED while " + waitingFor
                    + "\n" + Log.getStackTraceString(error) + "\n" + tree()
                : copyPath ? ReleaseSyncCopyPathLocalRuntimeProbe.FAILED : PRIVATE_QUOTA_SEED_FAILED);
            finish(1, result);
        }
    }

    private void create(String button, String path) {
        click(button, false);
        // The real IME can cover the confirmation below the focused path field.
        // Fill that field first, then release the IME before locating the button.
        setText(waitNode(node -> node.isEditable() && node.isFocused(), "focused note path"), path);
        hideKeyboard();
        click("Create and edit", false);
        waitLabel("Back");
        // Back can still belong to the previously restored document while the
        // Native create/open request is pending. Observe this exact new title.
        final String name = path.substring(path.lastIndexOf('/') + 1);
        waitNode(node -> APP.equals(string(node.getPackageName())) && !node.isClickable()
            && label(node,name,false) && titleBarControl(node), "newly created document title: " + name);
    }

    private AccessibilityNodeInfo richBody() {
        return waitNode(node -> APP.equals(string(node.getPackageName())) && node.isEditable()
            && label(node, "Markdown note body", false), "shared rich writing body");
    }

    private void setSelection(AccessibilityNodeInfo node, int from, int to) {
        Bundle selection = new Bundle();
        selection.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, from);
        selection.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, to);
        require(node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, selection), "Original editor selection rejected");
    }

    private void selectTheme(String current, String next) {
        selectTheme(current, next, true);
    }

    private void selectTheme(String current, String next, boolean close) {
        clickMenu("Settings");
        waitNode(node -> themeCard(node, current) && descendantLabel(node, "Active"), "original active theme card: " + current);
        AccessibilityNodeInfo option = waitNode(node -> themeCard(node, next), "shared desktop theme card: " + next);
        option.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SHOW_ON_SCREEN.getId());
        option = waitNode(node -> themeCard(node, next), "visible shared theme card: " + next);
        // Exactly one real tap; selected state alone does not prove rendered colors.
        activate(option);
        // WebView exposes aria-pressed as ToggleButton, not an Android checkable row.
        // The Active badge must belong to this exact card, not the previous selection.
        waitNode(node -> themeCard(node, next) && descendantLabel(node, "Active"), "selected theme card: " + next);
        retainThemeCards(next);
        if (!close) return;
        click("Close", false);
        waitLabel("New note");
    }

    private boolean themeCard(AccessibilityNodeInfo node, String name) {
        return APP.equals(string(node.getPackageName())) && label(node, name, false)
            && node.isEnabled() && node.isClickable()
            && "android.widget.ToggleButton".equals(string(node.getClassName()));
    }

    private boolean descendantLabel(AccessibilityNodeInfo root, String text) {
        List<AccessibilityNodeInfo> children = new ArrayList<>();
        children.add(root);
        for (int index = 0; index < children.size() && index < 200; index++) {
            AccessibilityNodeInfo node = children.get(index);
            if (index > 0 && node.isVisibleToUser() && label(node, text, false)) return true;
            for (int child = 0; child < node.getChildCount(); child++) {
                AccessibilityNodeInfo value = node.getChild(child);
                if (value != null) children.add(value);
            }
        }
        return false;
    }

    private void retainThemeCards(String current) {
        settleUi();
        File file = new File(getContext().getFilesDir(), "theme-cards-" + current + ".png");
        require(!file.exists(), "Theme card evidence already exists");
        Bitmap bitmap = ui.takeScreenshot();
        require(bitmap != null, "Theme card screenshot unavailable");
        try (FileOutputStream output = new FileOutputStream(file)) {
            require(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output), "Theme card screenshot failed");
            output.flush(); output.getFD().sync();
            progress.append("shared theme cards screenshot: ").append(file.getName()).append('\n');
        } catch (java.io.IOException error) { throw new IllegalStateException("Theme card evidence could not be retained", error); }
        finally { bitmap.recycle(); }
    }

    private boolean documentsUi(AccessibilityNodeInfo node) {
        return string(node.getPackageName()).endsWith(".documentsui");
    }

    private void longNote(boolean reopen) throws Exception {
        org.json.JSONObject report=new org.json.JSONObject();
        report.put("phase",reopen?"performance-reopen":"performance-create");
        report.put("physical_or_commercial_IME",false);
        report.put("input_backend","owned real InputConnection; ordered broadcast acknowledgement");
        long started=SystemClock.elapsedRealtimeNanos();
        if(reopen)open(OriginalLongNoteScenario.PATH);
        else create("New note",OriginalLongNoteScenario.PATH);
        AccessibilityNodeInfo body=noteBody();
        report.put("open_or_create_to_editable_ms",(SystemClock.elapsedRealtimeNanos()-started)/1_000_000.0);
        activateNoteBody(body);
        CompositionIme.awaitTarget(APP);
        if(reopen) {
            // Normal editor navigation, never replacing the whole long note.
            long now=SystemClock.uptimeMillis();
            for(int action:new int[]{KeyEvent.ACTION_DOWN,KeyEvent.ACTION_UP})
                require(ui.injectInputEvent(new KeyEvent(now,SystemClock.uptimeMillis(),action,
                    KeyEvent.KEYCODE_MOVE_END,0,KeyEvent.META_CTRL_ON),true),"Original long-note end navigation rejected");
        }
        org.json.JSONArray durations=new org.json.JSONArray();
        List<String> chunks=reopen?java.util.Collections.singletonList(OriginalLongNoteScenario.MARKER)
            :OriginalLongNoteScenario.chunks(OriginalLongNoteScenario.content());
        for(String chunk:chunks) {
            started=SystemClock.elapsedRealtimeNanos();
            CompositionIme.commit(APP,chunk); // Each original input exactly once; unknown is not retried.
            durations.put((SystemClock.elapsedRealtimeNanos()-started)/1_000_000.0);
        }
        report.put("original_commit_ack_ms",durations);
        started=SystemClock.elapsedRealtimeNanos();
        waitLabel("Draft kept on this device");
        report.put("after_input_to_draft_kept_label_ms",(SystemClock.elapsedRealtimeNanos()-started)/1_000_000.0);
        started=SystemClock.elapsedRealtimeNanos();save();
        report.put("save_to_saved_label_ms",(SystemClock.elapsedRealtimeNanos()-started)/1_000_000.0);
        report.put("timing_scope","UI readiness and original IME acknowledgements, not frame-paint or physical keystroke latency");
        File target=new File(getContext().getFilesDir(),report.getString("phase")+"-metrics.json");
        require(!target.exists(),"Original performance metrics already exist");
        try(FileOutputStream out=new FileOutputStream(target)) {
            out.write(report.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8));out.flush();out.getFD().sync();
        }
    }

    private void readonlyAuthStatus() {
        boolean shown=false;long until=SystemClock.uptimeMillis()+25_000;
        do {
            List<AccessibilityNodeInfo> matches=new ArrayList<>();
            for(AccessibilityNodeInfo node:nodes())if(APP.equals(string(node.getPackageName()))&&!node.isEditable()
                &&label(node,"No device connection records yet.",false)&&within(node,"Settings")&&within(node,"Saved connections"))matches.add(node);
            require(matches.size()<=1,"Ambiguous owned readonly connection status; no input sent");
            if(matches.size()==1) {
                AccessibilityNodeInfo node=matches.get(0),root=ui.getRootInActiveWindow();Rect bounds=new Rect(),window=new Rect();
                node.getBoundsInScreen(bounds);if(root!=null)root.getBoundsInScreen(window);
                if(root!=null&&APP.equals(string(root.getPackageName()))&&node.isVisibleToUser()&&bounds.width()>0&&bounds.height()>0
                    &&window.contains(bounds.centerX(),bounds.centerY())) {
                    progress.append("READONLY_AUTH_STATUS_VISIBLE action_show=").append(shown?1:0).append(" credential_input=0\n");return;
                }
                if(!shown){shown=true;require(node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SHOW_ON_SCREEN.getId()),"Owned readonly status could not be shown");}
            }
            SystemClock.sleep(150);
        }while(SystemClock.uptimeMillis()<until);
        throw new IllegalStateException("Owned readonly connection status is not visible; no credential input sent");
    }

    private JSONObject originalReferenceForm() throws Exception {
        File file=new File(getContext().getFilesDir(),"owned-reference-form.json");
        require(file.isFile()&&file.length()>0&&file.length()<=8192,"Bounded original reference form missing");
        byte[] raw=java.nio.file.Files.readAllBytes(file.toPath());JSONObject form=new JSONObject(new String(raw,java.nio.charset.StandardCharsets.UTF_8));
        require(form.length()==12&&form.getInt("schema")==1&&form.getString("scope").equals("local-references"),"Unreviewed reference form");
        require(form.getString("source_md").equals("reference-source.md")&&form.getString("source_canvas").equals("reference-source.canvas")
            &&form.getString("target_md").equals("reference-target-中文.md")&&form.getString("target_canvas").equals("reference-target-中文.canvas")
            &&form.getString("missing").equals("reference-missing.md")&&form.getString("unsafe").equals("javascript:owned_reference_must_stay_inert"),"Foreign reference path");
        for(String name:new String[]{"target_body","target_canvas_text","source_body","draft_body"})require(form.getString(name).length()>0&&form.getString(name).length()<=4096,"Unbounded reference text");
        StringBuilder hash=new StringBuilder();for(byte value:java.security.MessageDigest.getInstance("SHA-256").digest(raw))hash.append(String.format(java.util.Locale.ROOT,"%02x",value&255));
        progress.append("ORIGINAL_REFERENCE_FORM_SHA256 ").append(hash).append('\n');return form;
    }

    private void referenceTitle(String path) {
        waitNode(node->APP.equals(string(node.getPackageName()))&&!node.isClickable()
            &&label(node,path,false)&&titleBarControl(node),"original local reference destination title: "+path);
    }

    private void referenceSource(JSONObject form) throws Exception {
        String path=form.getString("source_md"),body=form.getString("draft_body");open(path);
        waitNode(node->editorContainsOriginalMarkdown(node,body),"unconfirmed original reference draft");
    }

    private boolean editorContainsOriginalMarkdown(AccessibilityNodeInfo node,String expected) {
        return APP.equals(string(node.getPackageName()))&&node.isEditable()&&node.isVisibleToUser()
            &&label(node,"Markdown note body",false)&&OriginalMarkdownAccessibility.matches(string(node.getText()),expected);
    }

    private void referencePreviewLink(String labelText) {
        // The article and toolbar share the accessible name. Tap only the button.
        hideKeyboard();clickMenu("More actions");
        Predicate<AccessibilityNodeInfo> toggle=node->APP.equals(string(node.getPackageName()))&&node.isEnabled()
            &&node.isClickable()&&label(node,"Read preview",false);
        activate(waitNode(toggle,"original preview toolbar action"),toggle);
        Predicate<AccessibilityNodeInfo> link=node->APP.equals(string(node.getPackageName()))&&node.isEnabled()
            &&node.isClickable()&&label(node,labelText,false)&&within(node,"Read preview");
        activate(waitNode(link,"review original preview link: "+labelText),link);
    }

    private void referenceReview(String href,boolean enabled) {
        waitNode(node->APP.equals(string(node.getPackageName()))&&label(node,href,false)
            &&within(node,"Original link address"),"exact original reviewed address");
        waitNode(node->APP.equals(string(node.getPackageName()))&&label(node,"Open",false)
            &&node.isClickable()&&node.isEnabled()==enabled&&within(node,"Original link address"),"original link open availability");
    }

    private void referenceDialogAction(String name) {
        Predicate<AccessibilityNodeInfo> action=node->APP.equals(string(node.getPackageName()))&&node.isEnabled()
            &&node.isClickable()&&label(node,name,false)&&within(node,"Original link address");
        activate(waitNode(action,"owned original link dialog action: "+name),action);
    }

    private void referenceDestination(JSONObject form,boolean canvas) throws Exception {
        referenceTitle(form.getString(canvas?"target_canvas":"target_md"));
        if(canvas){waitLabel("Free canvas");graphAction("Show all");graphNode("text: "+form.getString("target_canvas_text"));}
        else {String body=form.getString("target_body");waitNode(node->editorContainsOriginalMarkdown(node,body),"actual original target Markdown body");}
    }

    private void originalLocalReference(String phase) throws Exception {
        JSONObject form=originalReferenceForm();String source=form.getString("source_md"),sourceBody=form.getString("source_body");
        switch(phase) {
            case "reference-md-target-seed":create("New note",form.getString("target_md"));inputText(noteBody(),form.getString("target_body"));save();break;
            case "reference-canvas-target-seed":create("New canvas",form.getString("target_canvas"));save();break;
            case "reference-md-source-seed":create("New note",source);inputText(noteBody(),form.getString("source_body"));save();break;
            case "reference-canvas-source-seed":create("New canvas",form.getString("source_canvas"));save();break;
            case "reference-baseline":
                open(form.getString("target_canvas"));waitLabel("Free canvas");open(form.getString("source_canvas"));waitLabel("Free canvas");
                open(source);waitNode(node->editorContainsOriginalMarkdown(node,sourceBody),"original saved source links");break;
            case "reference-md-draft":inputText(noteBody(),form.getString("draft_body"));waitLabel("Draft kept on this device");break;
            case "reference-md-cancel":referencePreviewLink("Owned note target");referenceReview(form.getString("target_md"),true);referenceDialogAction("Close");referenceTitle(source);break;
            case "reference-md-note":
                // Cancel leaves the preview visible. Only the link is tapped here.
                Predicate<AccessibilityNodeInfo> link=node->APP.equals(string(node.getPackageName()))&&node.isEnabled()&&node.isClickable()
                    &&label(node,"Owned note target",false)&&within(node,"Read preview");
                activate(waitNode(link,"original preview link after cancel"),link);referenceReview(form.getString("target_md"),true);
                referenceDialogAction("Open");referenceDestination(form,false);break;
            case "reference-md-return":referenceSource(form);break;
            case "reference-md-canvas":referencePreviewLink("Owned canvas target");referenceReview(form.getString("target_canvas"),true);referenceDialogAction("Open");referenceDestination(form,true);break;
            case "reference-canvas-note":case "reference-canvas-canvas":
                boolean canvas=phase.equals("reference-canvas-canvas");String path=form.getString(canvas?"target_canvas":"target_md");
                open(form.getString("source_canvas"));waitLabel("Free canvas");graphAction("Show all");graphNode("file: "+path);graphAction("Properties");
                require(propertyValue(propertyControl("Node content"),"Node content",path),"Original Canvas reference path changed");
                AccessibilityNodeInfo review=propertyControl("Review file or link");
                activate(review,node->propertyVisible(node,"Canvas nodes and connections")&&within(node,"Canvas nodes and connections"));
                referenceReview(path,true);referenceDialogAction("Open");referenceDestination(form,canvas);break;
            case "reference-missing":
                referenceSource(form);referencePreviewLink("Missing owned target");referenceReview(form.getString("missing"),true);referenceDialogAction("Open");
                waitNode(node->APP.equals(string(node.getPackageName()))&&label(node,"The original note is no longer available.",false)
                    &&within(node,"Original link address"),"missing original target feedback without leaving the review");
                referenceReview(form.getString("missing"),true);referenceDialogAction("Close");referenceTitle(source);break;
            case "reference-unsupported":
                // The source preview survives Close; no Source/editor mutation.
                Predicate<AccessibilityNodeInfo> unsafe=node->APP.equals(string(node.getPackageName()))&&node.isEnabled()&&node.isClickable()
                    &&label(node,"Unsupported original scheme",false)&&within(node,"Read preview");
                activate(waitNode(unsafe,"unsupported original review link"),unsafe);referenceReview(form.getString("unsafe"),false);
                referenceDialogAction("Close");referenceTitle(source);break;
            case "reference-cold":
                open(form.getString("target_md"));referenceDestination(form,false);
                open(form.getString("target_canvas"));referenceDestination(form,true);referenceSource(form);break;
            default:throw new IllegalStateException("Unreviewed local reference phase");
        }
        progress.append("ORIGINAL_LOCAL_REFERENCE ").append(phase).append(" save=").append(phase.endsWith("-seed")?1:0).append('\n');
    }

    private void originalExternalDomain(String stage) throws Exception {
        require(Build.VERSION.SDK_INT==36&&(stage.equals("before")||stage.equals("after")||stage.equals("cleanup-before")||stage.equals("cleanup-after")),"Unreviewed own domain observation");
        android.content.pm.verify.domain.DomainVerificationManager manager=getContext().getSystemService(android.content.pm.verify.domain.DomainVerificationManager.class);
        require(manager!=null,"Domain verification manager unavailable");
        android.content.pm.verify.domain.DomainVerificationUserState state=manager.getDomainVerificationUserState(getContext().getPackageName());
        require(state!=null&&state.getPackageName().equals(getContext().getPackageName())
            &&state.getUser().equals(android.os.Process.myUserHandle())
            &&state.getUser().equals(android.os.UserHandle.getUserHandleForUid(0)),"Own system-user domain state unavailable");
        java.util.Map<String,Integer> states=state.getHostToStateMap();
        require(states.size()==1&&states.containsKey(OriginalExternalUri.HOST),"Unexpected test-package domains");
        JSONObject value=new JSONObject().put("schema",1).put("scope","external-links").put("stage",stage)
            .put("package",state.getPackageName()).put("user_id",0)
            .put("link_handling_allowed",state.isLinkHandlingAllowed()).put("host_states",new JSONObject(states))
            .put("internet_verification_claimed",false);
        File file=new File(getContext().getFilesDir(),"owned-external-domain-"+stage+".json");
        require(file.createNewFile(),"Original own domain observation already exists");
        try(FileOutputStream output=new FileOutputStream(file)){
            output.write((value.toString()+"\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));output.flush();output.getFD().sync();
        }
        progress.append("ORIGINAL_EXTERNAL_DOMAIN_READ ").append(stage).append(" product_action=0\n");
    }

    private JSONObject originalExternalForm() throws Exception {
        File file=new File(getContext().getFilesDir(),"owned-external-form.json");
        require(file.isFile()&&file.length()>0&&file.length()<=8192,"Bounded original external form missing");
        byte[] raw=java.nio.file.Files.readAllBytes(file.toPath());JSONObject form=new JSONObject(new String(raw,java.nio.charset.StandardCharsets.UTF_8));
        require(form.length()==8&&form.getInt("schema")==1&&form.getString("scope").equals("external-links")
            &&form.getString("source_md").equals("external-source.md")&&form.getString("source_canvas").equals("external-source.canvas")
            &&form.getString("markdown_uri").equals(OriginalExternalUri.MD)&&form.getString("canvas_uri").equals(OriginalExternalUri.CANVAS),
            "Foreign or reinterpreted external form");
        for(String name:new String[]{"source_body","draft_body"})require(form.getString(name).length()>0&&form.getString(name).length()<=4096,"Unbounded original external text");
        StringBuilder hash=new StringBuilder();for(byte value:java.security.MessageDigest.getInstance("SHA-256").digest(raw))hash.append(String.format(java.util.Locale.ROOT,"%02x",value&255));
        progress.append("ORIGINAL_EXTERNAL_FORM_SHA256 ").append(hash).append('\n');return form;
    }

    private void externalAbsent() {
        for(String key:new String[]{"markdown","canvas"})require(!new File(getContext().getFilesDir(),"owned-external-"+key+".received.json").exists(),"Unexpected external intent before explicit Open");
        require(!new File(getContext().getFilesDir(),"owned-external-receiver-error.json").exists(),"Unexpected external receiver failure");
    }

    private void externalReceived(String key) throws Exception {
        File root=getContext().getFilesDir(),record=new File(root,"owned-external-"+key+".received.json");
        long until=SystemClock.uptimeMillis()+10000;
        while(!record.exists()) {
            require(!new File(root,"owned-external-receiver-error.json").exists(),"Owned external receiver refused original intent");
            require(SystemClock.uptimeMillis()<until,"Original external intent receipt missing; Open must not be retried");SystemClock.sleep(100);
        }
        require(record.isFile()&&record.length()>0&&record.length()<=8192,"Unbounded external receipt");
        JSONObject value=new JSONObject(new String(java.nio.file.Files.readAllBytes(record.toPath()),java.nio.charset.StandardCharsets.UTF_8));
        File armed=new File(root,"owned-external-"+key+".armed.json");
        require(armed.isFile()&&armed.length()>0&&armed.length()<=4096,"Original external intent missing");
        JSONObject original=new JSONObject(new String(java.nio.file.Files.readAllBytes(armed.toPath()),java.nio.charset.StandardCharsets.UTF_8));
        require(value.length()==11&&value.getInt("schema")==1&&value.getString("scope").equals("external-links")
            &&value.getString("key").equals(key)&&value.getString("operation_id").equals(original.getString("operation_id"))
            &&value.getString("original_uri").equals(OriginalExternalUri.original(key))
            &&OriginalExternalUri.key(value.getString("actual_action"),value.getString("actual_data_uri"),value.getBoolean("actual_browsable")).equals(key)
            &&value.getString("receiver_package").equals(getContext().getPackageName())&&!value.getBoolean("browser_or_network_or_physical_verified"),
            "External receipt does not match original reviewed Open");
        progress.append("ORIGINAL_EXTERNAL_RECEIVED ").append(key).append(" operation=").append(original.getString("operation_id")).append('\n');
    }

    private void originalExternalReference(String phase) throws Exception {
        JSONObject form=originalExternalForm();String source=form.getString("source_md");
        switch(phase) {
            case "external-md-seed":create("New note",source);inputText(noteBody(),form.getString("source_body"));save();break;
            case "external-canvas-seed":create("New canvas",form.getString("source_canvas"));save();break;
            case "external-baseline":
                externalAbsent();open(form.getString("source_canvas"));waitLabel("Free canvas");open(source);
                waitNode(node->editorContainsOriginalMarkdown(node,form.optString("source_body")),"saved original external link text");break;
            case "external-draft":inputText(noteBody(),form.getString("draft_body"));waitLabel("Draft kept on this device");break;
            case "external-cancel":
                externalAbsent();referencePreviewLink("Owned external Markdown");referenceReview(OriginalExternalUri.MD,true);
                referenceDialogAction("Close");referenceTitle(source);externalAbsent();break;
            case "external-md-open":
                externalAbsent();
                Predicate<AccessibilityNodeInfo> link=node->APP.equals(string(node.getPackageName()))&&node.isEnabled()&&node.isClickable()
                    &&label(node,"Owned external Markdown",false)&&within(node,"Read preview");
                activate(waitNode(link,"original external preview link after cancel"),link);referenceReview(OriginalExternalUri.MD,true);
                referenceDialogAction("Open");externalReceived("markdown");referenceTitle(source);break;
            case "external-canvas-open":
                open(form.getString("source_canvas"));waitLabel("Free canvas");graphAction("Show all");
                graphNode("link: "+OriginalExternalUri.HOST);graphAction("Properties");
                require(propertyValue(propertyControl("Node content"),"Node content",OriginalExternalUri.CANVAS),"Original uppercase Canvas URI was changed");
                AccessibilityNodeInfo review=propertyControl("Review file or link");
                activate(review,node->propertyVisible(node,"Canvas nodes and connections")&&within(node,"Canvas nodes and connections"));
                referenceReview(OriginalExternalUri.CANVAS,true);referenceDialogAction("Open");externalReceived("canvas");referenceTitle(form.getString("source_canvas"));break;
            case "external-cold":
                externalReceived("markdown");externalReceived("canvas");open(form.getString("source_canvas"));waitLabel("Free canvas");open(source);
                waitNode(node->editorContainsOriginalMarkdown(node,form.optString("draft_body")),"unconfirmed original external draft after cold start");break;
            default:throw new IllegalStateException("Unreviewed external phase");
        }
        progress.append("ORIGINAL_EXTERNAL_REFERENCE ").append(phase).append(" save=").append(phase.endsWith("-seed")?1:0).append('\n');
    }

    private void candidateLanguageRead(String phase) throws Exception {
        boolean chinese=phase.equals("candidate-language-zh");
        if(phase.equals("candidate-language-en")||phase.equals("candidate-language-cold")) {
            open(CANVAS);graphAction("Show all");graphNode("text: "+NODE);graphAction("Properties");
        } else {
            boolean beforeChinese=phase.equals("candidate-language-return");
            String settings=beforeChinese?"设置":"Settings",navigation=beforeChinese?"主导航":"Main navigation";
            Predicate<AccessibilityNodeInfo> title=value->{
                AccessibilityNodeInfo parent=value.getParent();
                return parent!=null&&APP.equals(string(parent.getPackageName()))
                    &&descendantLabel(parent,navigation)&&descendantLabel(parent,settings);
            };
            AccessibilityNodeInfo button=waitNode(value->APP.equals(string(value.getPackageName()))
                &&value.isEnabled()&&value.isClickable()&&label(value,settings,false)&&title.test(value),"owned localized settings title control");
            activate(button,title);
            String language=beforeChinese?"界面语言":"Interface language";
            Predicate<AccessibilityNodeInfo> select=value->APP.equals(string(value.getPackageName()))&&value.isEnabled()
                &&value.isClickable()&&label(value,language,false)&&within(value,settings);
            AccessibilityNodeInfo control=waitNode(select,"owned interface-language selector");activate(control,select);
            String choice=chinese?"中文":"English";
            Predicate<AccessibilityNodeInfo> option=value->APP.equals(string(value.getPackageName()))&&value.isEnabled()
                &&value.isVisibleToUser()&&"android.widget.CheckedTextView".equals(string(value.getClassName()))&&label(value,choice,false);
            activate(waitNode(option,"owned Native interface-language option"),option);
            waitLabel(chinese?"外观与语言":"Appearance and language");
            click(chinese?"关闭":"Close",false);
        }
        String region=chinese?"画布节点与连接":"Canvas nodes and connections";
        waitLabel(chinese?"自由画布":"Free canvas");
        String[] names=chinese?new String[]{"节点内容","标签","横坐标","纵坐标","宽度","高度","节点颜色"}
            :new String[]{"Node content","Label","x","y","width","height","Node color"};
        for(int index=0;index<names.length;index++) {
            String name=names[index];boolean shown=false;AccessibilityNodeInfo found=null;
            long until=SystemClock.uptimeMillis()+25_000;
            do {
                List<AccessibilityNodeInfo> matches=new ArrayList<>();
                for(AccessibilityNodeInfo node:nodes())if(APP.equals(string(node.getPackageName()))&&node.isEnabled()
                    &&within(node,region)&&OriginalCanvasProperty.localizedControl(name,string(node.getText()),
                        Build.VERSION.SDK_INT>=26?string(node.getHintText()):"",string(node.getContentDescription()),
                        node.isEditable(),node.isClickable(),"android.widget.Spinner".equals(string(node.getClassName()))))matches.add(node);
                require(matches.size()<=1,"Ambiguous localized property; no content input sent");
                if(matches.size()==1) {
                    AccessibilityNodeInfo node=matches.get(0);
                    if(propertyVisible(node,region)){found=node;break;}
                    if(!shown){shown=true;require(node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SHOW_ON_SCREEN.getId()),"Localized property could not be shown");}
                }
                SystemClock.sleep(150);
            }while(SystemClock.uptimeMillis()<until);
            require(found!=null,"Localized property not visible");
            if(index==0)require(propertyValue(found,name,NODE),"Language preference changed the original Canvas text");
            progress.append("CANDIDATE_LOCALE_READ ").append(phase).append(' ').append(name).append(" content_input=0\n");
        }
        waitNode(value->APP.equals(string(value.getPackageName()))&&label(value,chinese?"保存":"Save",false)
            &&!value.isEnabled(),"language preference must not enable Save");
        progress.append("CANDIDATE_LOCALE_OK ").append(phase).append(" content_input=0 save=0\n");
    }

    private boolean propertyVisible(AccessibilityNodeInfo node,String region) {
        if(!APP.equals(string(node.getPackageName()))||!node.isVisibleToUser())return false;
        AccessibilityNodeInfo panel=node;
        for(int depth=0;panel!=null&&depth<32&&!label(panel,region,false);depth++)panel=panel.getParent();
        if(panel==null||!label(panel,region,false)||!APP.equals(string(panel.getPackageName())))return false;
        AccessibilityNodeInfo root=ui.getRootInActiveWindow();
        if(root==null||!APP.equals(string(root.getPackageName())))return false;
        Rect clip=new Rect(),window=new Rect(),control=new Rect(),heading=new Rect();
        panel.getBoundsInScreen(clip);root.getBoundsInScreen(window);node.getBoundsInScreen(control);
        if(!clip.intersect(window))return false;
        List<AccessibilityNodeInfo> children=new ArrayList<>();children.add(panel);int headings=0;
        for(int index=0;index<children.size()&&index<600;index++) {
            AccessibilityNodeInfo child=children.get(index);
            if(APP.equals(string(child.getPackageName()))&&child.isVisibleToUser()&&child.isClickable()
                &&(label(child,"Collapse right sidebar",false)||label(child,"收起右侧栏",false))) {
                child.getBoundsInScreen(heading);headings++;
            }
            for(int j=0;j<child.getChildCount();j++){AccessibilityNodeInfo value=child.getChild(j);if(value!=null)children.add(value);}
        }
        boolean visible=OriginalCanvasProperty.visible(new int[]{control.left,control.top,control.right,control.bottom},
            new int[]{clip.left,clip.top,clip.right,clip.bottom},new int[]{heading.left,heading.top,heading.right,heading.bottom},headings==1,true);
        if(!visible)progress.append("PROPERTY_CLIP_REFUSED control=").append(control.toShortString())
            .append(" panel=").append(clip.toShortString()).append(" heading=").append(heading.toShortString()).append(" headings=").append(headings).append('\n');
        return visible;
    }

    private AccessibilityNodeInfo propertyControl(String name) {
        long until=SystemClock.uptimeMillis()+25_000;boolean shown=false;
        do {
            List<AccessibilityNodeInfo> found=new ArrayList<>();
            for(AccessibilityNodeInfo node:nodes())if(APP.equals(string(node.getPackageName()))&&node.isEnabled()
                &&(node.isEditable()||node.isClickable()||"android.widget.Spinner".equals(string(node.getClassName())))
                &&label(node,name,false)&&within(node,"Canvas nodes and connections"))found.add(node);
            require(found.size()<=1,"Ambiguous original property control; no input sent");
            if(found.size()==1) {
                AccessibilityNodeInfo node=found.get(0);
                if(propertyVisible(node,"Canvas nodes and connections"))return node;
                if(!shown) { shown=true;require(node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SHOW_ON_SCREEN.getId()),"Original property control could not be shown"); }
            }
            SystemClock.sleep(150);
        }while(SystemClock.uptimeMillis()<until);
        throw new IllegalStateException("Original named property control not visible");
    }

    private boolean propertyValue(AccessibilityNodeInfo node,String name,String expected) {
        return label(node,name,false)&&(string(node.getText()).equals(expected)||string(node.getText()).equals(expected+", "+name));
    }

    private void remainingCanvasProperties(String phase) throws Exception {
        String path="properties-original.canvas";
        if(phase.equals("properties-seed")) { create("New canvas",path);save();return; }
        if(phase.equals("properties-open")||phase.equals("properties-cold")) { open(path);waitLabel("Free canvas");return; }
        File form=new File(getContext().getFilesDir(),"owned-properties-form.json");
        require(form.isFile()&&form.length()>0&&form.length()<=8192,"Original property form missing or unbounded");
        org.json.JSONObject value=new org.json.JSONObject(new String(java.nio.file.Files.readAllBytes(form.toPath()),java.nio.charset.StandardCharsets.UTF_8)).getJSONObject(phase);
        require(value.getInt("schema")==1&&value.getString("scope").equals("canvas-properties")
            &&value.getString("phase").equals(phase),"Original property phase does not match the reviewed form");
        require(value.getString("target_id").matches("917cc458-6ab0-43bf-8c12-2bc54c0ae10[1-5]"),"Foreign property fixture identity");
        graphClosePanel();graphAction("Show all");graphNode(value.getString("target_node_label"));graphAction("Properties");
        if(!value.getString("edge_label").isEmpty())graphInspectorAction(value.getString("edge_label"));
        org.json.JSONArray fields=value.getJSONArray("fields");require(fields.length()>0&&fields.length()<=7,"Unbounded original property form");
        String names="|Label|Node content|Background image path|Heading or block subpath|Node color|Source node|Destination node|From side|To side|From arrow|To arrow|Color|";
        for(int i=0;i<fields.length();i++) {
            org.json.JSONObject field=fields.getJSONObject(i);
            String name=field.getString("name"),before=field.getString("before"),after=field.getString("after"),kind=field.getString("kind");
            require(names.contains("|"+name+"|")&&before.length()<=512&&after.length()<=512&&!before.equals(after),"Unreviewed property field or value");
            AccessibilityNodeInfo control=propertyControl(name);
            require(propertyValue(control,name,before),"Original property value changed before input; no input sent");
            if(kind.equals("input")) { require(control.isEditable(),"Original property input is not editable");setText(control,after);hideKeyboard(); }
            else {
                require(kind.equals("select"),"Unknown original property control kind");
                activate(control,node->label(node,name,false)&&within(node,"Canvas nodes and connections")&&propertyVisible(node,"Canvas nodes and connections"));
                AccessibilityNodeInfo option=waitNode(node->APP.equals(string(node.getPackageName()))&&node.isVisibleToUser()&&node.isEnabled()
                    &&"android.widget.CheckedTextView".equals(string(node.getClassName()))&&label(node,after,false),"original Native property option");
                activate(option,node->"android.widget.CheckedTextView".equals(string(node.getClassName()))&&label(node,after,false));
            }
            require(propertyValue(propertyControl(name),name,after),"Original property result differs after the sole input");
            progress.append("ORIGINAL_PROPERTY_FIELD ").append(phase).append(' ').append(field.getString("key")).append(" input=1\n");
        }
        graphClosePanel();save();
        progress.append("ORIGINAL_PROPERTY_FORM ").append(phase).append(" fields=").append(fields.length()).append(" save=1\n");
    }

    private void canvasStorageRecovery(String phase) throws Exception {
        String path="full-area/original.canvas",text="Canvas 空间不足草稿 😀 / preserve this original content";
        switch(phase) {
            case "canvas-storage-seed":create("New canvas",path);save();break;
            case "canvas-storage-edit":
                waitLabel("Free canvas");graphAction("Text");graphValue("Node content",text);graphClosePanel();
                waitLabel("Draft kept on this device");break;
            case "canvas-storage-fail":
                waitLabel("Draft kept on this device");click("Save",false);
                waitLabel("FILESYSTEM_ERROR");waitLabel("Completion is not yet confirmed.");break;
            case "canvas-storage-check":
                waitLabel("Completion is not yet confirmed.");click("Check original result",false);
                waitLabel("Completion is not yet confirmed.");break;
            case "canvas-storage-retry":
                waitLabel("Completion is not yet confirmed.");click("Retry original content",false);waitLabel("Saved");break;
            case "canvas-storage-cold":
                clickTitleBar("Files");
                AccessibilityNodeInfo folder=waitNode(node->label(node,"full-area",false)&&node.isEnabled()&&fileDrawerRow(node),"original owned Canvas directory");
                activate(folder,this::fileDrawerRow);
                AccessibilityNodeInfo file=waitNode(node->label(node,"original.canvas",false)&&node.isEnabled()&&fileDrawerRow(node),"original recovered Canvas file");
                activate(file,this::fileDrawerRow);waitLabel("Free canvas");
                waitNode(node->APP.equals(string(node.getPackageName()))&&label(node,"text: "+text,false)&&!node.isEditable(),"cold original recovered Canvas node");
                waitNode(node->APP.equals(string(node.getPackageName()))&&label(node,"Save",false)&&!node.isEnabled(),"cold original Canvas remains saved");break;
            default:throw new IllegalStateException("Unknown owned Canvas storage phase");
        }
    }

    private void storageRecovery(String phase) throws Exception {
        if (phase.equals("storage-seed")) {
            create("New note", OriginalStorageScenario.PATH);
            inputText(noteBody(), OriginalStorageScenario.ORIGINAL);
            save();
        } else if (phase.equals("storage-fail")) {
            require(OriginalMarkdownAccessibility.matches(string(noteBody().getText()), OriginalStorageScenario.ORIGINAL),
                "Original storage seed is not open; no input sent");
            inputText(noteBody(), OriginalStorageScenario.UPDATED);
            waitLabel("Draft kept on this device");
            click("Save", false); // Exactly one original Save, never retried here.
            waitLabel("FILESYSTEM_ERROR");
            waitLabel("Completion is not yet confirmed.");
        } else if (phase.equals("storage-check")) {
            waitLabel("Completion is not yet confirmed.");
            click("Check original result", false);
            waitLabel("Completion is not yet confirmed.");
        } else if (phase.equals("storage-retry")) {
            waitLabel("Completion is not yet confirmed.");
            click("Retry original content", false);
            waitLabel("Saved");
        } else {
            require(phase.equals("storage-cold"), "Unknown storage phase");
            clickTitleBar("Files");
            AccessibilityNodeInfo folder=waitNode(node -> label(node,"full-area",false)
                && node.isEnabled() && fileDrawerRow(node), "original owned full-area directory");
            activate(folder, this::fileDrawerRow);
            AccessibilityNodeInfo file=waitNode(node -> label(node,"original.md",false)
                && node.isEnabled() && fileDrawerRow(node), "original recovered note in its directory");
            activate(file, this::fileDrawerRow);
            waitNode(node -> APP.equals(string(node.getPackageName())) && !node.isClickable()
                && label(node,"original.md",false) && titleBarControl(node), "opened original recovered document");
            require(OriginalMarkdownAccessibility.matches(string(noteBody().getText()), OriginalStorageScenario.UPDATED),
                "Actual cold original storage note differs");
        }
    }

    private void originalAtomicWrite(String phase) throws Exception {
        if(phase.equals("atomic-seed")) {
            create("New note",OriginalAtomicWrite.PATH);inputText(noteBody(),OriginalAtomicWrite.ORIGINAL);save();
        } else if(phase.equals("atomic-edit")) {
            require(OriginalMarkdownAccessibility.matches(string(noteBody().getText()),OriginalAtomicWrite.ORIGINAL),
                "Original atomic seed is not open; no input sent");
            inputText(noteBody(),OriginalAtomicWrite.UPDATED);waitLabel("Draft kept on this device");
        } else if(phase.equals("atomic-save")) {
            require(OriginalMarkdownAccessibility.matches(string(noteBody().getText()),OriginalAtomicWrite.UPDATED),
                "Original atomic pending body changed; no Save sent");
            // The parent must deliberately interrupt this one invocation at
            // the original OS replacement boundary. An ordinary success fails.
            atomicTouchMark("before");
            click("Save",false);
            atomicTouchMark("after");
            long until=SystemClock.uptimeMillis()+120_000;
            while(SystemClock.uptimeMillis()<until&&!visibleLabel("Saved"))SystemClock.sleep(100);
            require(visibleLabel("Saved"),"Original atomic Save did not complete; no retry sent");
        } else {
            require(phase.equals("atomic-cold"),"Unknown original atomic phase");clickTitleBar("Files");
            AccessibilityNodeInfo folder=waitNode(node->label(node,"atomic-area",false)&&node.isEnabled()&&fileDrawerRow(node),"owned atomic directory");
            activate(folder,this::fileDrawerRow);
            AccessibilityNodeInfo file=waitNode(node->label(node,"original.md",false)&&node.isEnabled()&&fileDrawerRow(node),"owned atomic original");
            activate(file,this::fileDrawerRow);
            waitNode(node->APP.equals(string(node.getPackageName()))&&!node.isClickable()&&label(node,"original.md",false)
                &&titleBarControl(node),"opened recovered atomic original");
            if(visibleLabel("Completion is not yet confirmed.")) {
                click("Check original result",false);waitLabel("Saved");
            }
            require(OriginalMarkdownAccessibility.matches(string(noteBody().getText()),OriginalAtomicWrite.UPDATED),"Cold original atomic body differs");
        }
    }

    private void atomicTouchMark(String stage) throws java.io.IOException {
        String nonce=arguments.getString("atomic_nonce","");
        require(nonce.matches("[0-9a-f]{32}")&&(stage.equals("before")||stage.equals("after")),"Original atomic touch scope refused");
        File target=new File(getContext().getFilesDir(),"atomic-"+nonce+"-"+stage+".json");
        require(target.createNewFile(),"Original atomic touch checkpoint already exists");
        String value="{\"nonce\":\""+nonce+"\",\"stage\":\""+stage+"\",\"uptime_ms\":"+SystemClock.uptimeMillis()+"}\n";
        try(FileOutputStream out=new FileOutputStream(target)) {
            out.write(value.getBytes(java.nio.charset.StandardCharsets.US_ASCII));out.flush();out.getFD().sync();
        }
    }

    private void originalDocumentLimits(String phase) throws Exception {
        String[] paths={"limits-exact.md","limits-over.md","limits-above-md.canvas","limits-exact.canvas","limits-over.canvas"};
        if(phase.equals("limits-seed")) {
            create("New note","limits-seed.md");
            inputText(noteBody(),"# Limits seed 原件 😀\nOne actual original GUI Save.\n");save();return;
        }
        if(phase.equals("limits-list")) {
            waitFilePageReady("limits-seed.md");
            if(!visibleFilePanel())clickTitleBar("Files");
            for(String path:paths)waitNode(n->label(n,path,false)&&n.isEnabled()&&fileDrawerRow(n),"owned original byte-limit file: "+path);
            AccessibilityNodeInfo close=waitNode(n->label(n,"Close",false)&&fileDrawerRow(n),"owned file panel Close");
            activate(close,this::fileDrawerRow);return;
        }
        String path;boolean allowed;
        switch(phase) {
            case "limits-md":path=paths[0];allowed=true;break;
            case "limits-md-over":path=paths[1];allowed=false;break;
            case "limits-canvas-over-md":path=paths[2];allowed=true;break;
            case "limits-canvas":case "limits-cold":path=paths[3];allowed=true;break;
            case "limits-canvas-over":path=paths[4];allowed=false;break;
            default:throw new IllegalStateException("Unknown document-limit phase");
        }
        if(!allowed) {
            clickTitleBar("Files");
            AccessibilityNodeInfo file=waitNode(n->label(n,path,false)&&n.isEnabled()&&fileDrawerRow(n),"original oversize file");
            activate(file,this::fileDrawerRow);
            // An unsuccessful open keeps the file drawer for recovery. Close
            // that same owned panel once to read its original scoped feedback.
            AccessibilityNodeInfo close=waitNode(n->label(n,"Close",false)&&fileDrawerRow(n),"owned file panel after refused open");
            activate(close,this::fileDrawerRow);
            waitNode(n->APP.equals(string(n.getPackageName()))&&n.isVisibleToUser()
                &&label(n,"This file exceeds editing limits (Markdown 1 MiB, canvas 4 MiB).",false),"actual original Native size refusal");
        } else {
            open(path);
            if(path.endsWith(".canvas"))waitNode(n->APP.equals(string(n.getPackageName()))&&n.isVisibleToUser()
                &&label(n,"text: Limits 原节点 😀",false),"actual original bounded Canvas node");
            else require(noteBody().isEditable(),"Accepted original Markdown has no editor");
            AccessibilityNodeInfo save=waitNode(n->APP.equals(string(n.getPackageName()))&&n.isVisibleToUser()
                &&label(n,"Save",false),"original saved file Save action");
            require(!save.isEnabled(),"Read-only open enabled a new Save");
        }
        progress.append("ORIGINAL_DOCUMENT_LIMIT path=").append(path).append(" allowed=").append(allowed?1:0).append('\n');
    }

    private void originalNoteSearch(String phase) throws Exception {
        if(phase.equals("search-seed-original")||phase.equals("search-seed-control")) {
            boolean original=phase.equals("search-seed-original");
            create("New note",original?OriginalNoteSearch.PATH:OriginalNoteSearch.CONTROL_PATH);
            inputText(noteBody(),original?OriginalNoteSearch.SEED:OriginalNoteSearch.CONTROL);save();return;
        }
        if(phase.equals("search-browse")) {
            waitSearchLanding();clickTitleBar("Files");
            AccessibilityNodeInfo folder=waitNode(n->label(n,OriginalNoteSearch.DIRECTORY,false)&&n.isEnabled()&&fileDrawerRow(n),"original Chinese directory, not a recent-note card");
            activate(folder,this::fileDrawerRow);
            searchResult(OriginalNoteSearch.NAME,OriginalNoteSearch.CONTROL_NAME,true);
            return;
        }
        if(phase.equals("search-open")) {
            searchOnce(OriginalNoteSearch.NEGATIVE);searchResult(null,null,false);
            searchOnce("资料😀");searchResult(OriginalNoteSearch.NAME,OriginalNoteSearch.CONTROL_NAME,false);
            AccessibilityNodeInfo file=waitNode(n->label(n,OriginalNoteSearch.NAME,false)&&n.isEnabled()&&fileDrawerRow(n),"original literal-search file");
            activate(file,this::fileDrawerRow);
            waitNode(n->APP.equals(string(n.getPackageName()))&&!n.isClickable()&&label(n,OriginalNoteSearch.NAME,false)&&titleBarControl(n),"original searched document title");
            require(OriginalMarkdownAccessibility.matches(string(noteBody().getText()).replace("\r\n","\n"),OriginalNoteSearch.ORIGINAL.replace("\r\n","\n")),"Actual searched original Markdown body differs");
            return;
        }
        int index=OriginalNoteSearch.queryIndex(phase);
        searchOnce(OriginalNoteSearch.NEGATIVE);searchResult(null,null,false);
        searchOnce(OriginalNoteSearch.QUERIES[index]);
        String expected=OriginalNoteSearch.expected(index),other=index==5?OriginalNoteSearch.NAME:OriginalNoteSearch.CONTROL_NAME;
        searchResult(expected,other,false);
        progress.append("ORIGINAL_NOTE_SEARCH_RESULT ").append(index).append(" negative=0 positive=1\n");
    }
    private void waitSearchLanding() {
        long until=SystemClock.uptimeMillis()+25_000;
        do {
            int fields=0;
            for(AccessibilityNodeInfo node:nodes())if(node.isVisibleToUser())fields|=OriginalNoteSearch.landingField(
                APP.equals(string(node.getPackageName())),string(node.getClassName()),string(node.getText()),
                string(node.getContentDescription()),node.isEditable(),node.isEnabled(),node.isClickable());
            if(OriginalNoteSearch.landingReady(fields)) {
                progress.append("ORIGINAL_SEARCH_LANDING fields=15 optional_note_shortcuts_not_required\n");return;
            }
            SystemClock.sleep(150);
        }while(SystemClock.uptimeMillis()<until);
        throw new IllegalStateException("Original owned workspace landing was not observed");
    }
    private void searchOnce(String query) {
        AccessibilityNodeInfo input=waitNode(n->APP.equals(string(n.getPackageName()))&&n.isEditable()&&label(n,"Search names and text",false),"owned exact file-search input");
        setText(input,query);hideKeyboard();
        java.util.function.Predicate<AccessibilityNodeInfo> button=n->OriginalNoteSearch.searchButton(APP.equals(string(n.getPackageName())),string(n.getClassName()),string(n.getText()),string(n.getContentDescription()),n.isEnabled(),n.isClickable());
        AccessibilityNodeInfo original=waitNode(button,"owned actual Search submit button");activate(original,button);
    }
    private void searchResult(String expected,String other,boolean both) {
        if(expected==null)waitLabel("No saved notes here");
        else waitNode(n->label(n,expected,false)&&fileDrawerRow(n),"original actual search-result leaf");
        if(both)waitNode(n->label(n,other,false)&&fileDrawerRow(n),"second actual directory leaf");
        int main=0,control=0;
        for(AccessibilityNodeInfo node:nodes())if(node.isVisibleToUser()&&fileDrawerRow(node)) {
            if(label(node,OriginalNoteSearch.NAME,false))main++;
            if(label(node,OriginalNoteSearch.CONTROL_NAME,false))control++;
        }
        if(expected==null)require(main==0&&control==0,"Empty actual search still has an owned result");
        else if(both)require(main==1&&control==1,"Original nested directory did not show both files");
        else require(main==(expected.equals(OriginalNoteSearch.NAME)?1:0)&&control==(expected.equals(OriginalNoteSearch.CONTROL_NAME)?1:0),"Search is not the exact literal result or leaked the nonmatching control");
    }

    private void copyPathDrawerRow(String name) {
        Predicate<AccessibilityNodeInfo> row = node -> label(node, name, false) && node.isEnabled()
            && fileDrawerRow(node);
        activate(waitNode(row, "fixed copy-path file drawer row"), row);
    }

    private String copyPathReview(String path, String destination, String expected) {
        List<AccessibilityNodeInfo> observed = nodes();
        try {
            java.util.Set<String> labels = new java.util.HashSet<>();
            StringBuilder text = new StringBuilder();
            require(observed.size() <= 3000, "Copy-path review node limit");
            for (AccessibilityNodeInfo node : observed) {
                if (!APP.equals(string(node.getPackageName())) || !node.isVisibleToUser()
                    || node.isEditable() || node.isPassword()) continue;
                String value = string(node.getText());
                String description = string(node.getContentDescription());
                require(value.length() <= 4096 && description.length() <= 4096
                    && text.length() + value.length() + description.length() < 16384,
                    "Copy-path review exceeds the fixed bound");
                text.append(value).append('\n').append(description).append('\n');
                labels.add(value);
                labels.add(description);
            }
            require(labels.contains("Awaiting confirmation") && labels.contains("Original operation")
                && labels.contains("Saved version") && labels.contains(path)
                && labels.contains(destination == null ? "Review deletion" : "Review a new note path")
                && (destination == null || labels.contains(destination))
                && expected.equals(OriginalFileActions.expected(text.toString())), "Wrong original copy-path review");
            return OriginalFileActions.operation(text.toString());
        } finally {
            for (AccessibilityNodeInfo node : observed) node.recycle();
        }
    }

    private void copyPathLocalEdit(boolean delete) throws Exception {
        final String original = "notes/original.md";
        final String alternate = "notes/Résumé.md/part.md";
        final String expected = delete
            ? "34a780ad578b997db55b260beb60b501f3e04d30ba1a51fcf43cd8dd1241780d"
            : "89ea49e719d56eb4e81afde612123723dfaed28af6e6e226998b2e9fcdca6b6e";
        File directory = getContext().getNoBackupFilesDir();
        require(directory != null && directory.isDirectory(), "Unowned copy-path intent root");
        String canonical = directory.getCanonicalPath();
        String legacy = "/data/data/cc.kronecker.opennexus.testdriver/no_backup";
        String current = "/data/user/0/cc.kronecker.opennexus.testdriver/no_backup";
        require((legacy.equals(canonical) || current.equals(canonical))
            && (legacy.equals(directory.getAbsolutePath()) || current.equals(directory.getAbsolutePath())),
            "Unowned copy-path intent root");
        java.nio.file.Path intent = java.nio.file.Path.of(canonical).resolve(delete
            ? "owned-copy-path-local-delete-intent" : "owned-copy-path-local-move-intent");
        require(java.nio.file.Files.notExists(intent, java.nio.file.LinkOption.NOFOLLOW_LINKS),
            "Original copy-path action already admitted");

        if (!visibleFilePanel()) clickTitleBar("Files");
        copyPathDrawerRow("notes");
        if (!delete) copyPathDrawerRow("Résumé.md");
        String leaf = delete ? "original.md" : "part.md";
        copyPathDrawerRow(leaf);
        waitNode(node -> APP.equals(string(node.getPackageName())) && !node.isClickable()
            && label(node, leaf, false) && titleBarControl(node), "opened fixed copy-path document");
        hideKeyboard();
        localDocumentAction(delete ? "Delete" : "Rename");
        if (!delete) {
            setText(waitNode(node -> APP.equals(string(node.getPackageName())) && node.isEditable()
                && label(node, "Note path", false), "fixed copy-path destination field"), original);
            hideKeyboard();
            localFileButton("Review action");
        }
        waitLabel("Awaiting confirmation");
        String path = delete ? original : alternate;
        String destination = delete ? null : original;
        String operation = copyPathReview(path, destination, expected);
        byte[] raw = (operation + "\n" + expected + "\n").getBytes(java.nio.charset.StandardCharsets.US_ASCII);
        try (java.nio.channels.FileChannel channel = java.nio.channels.FileChannel.open(intent,
                java.nio.file.StandardOpenOption.CREATE_NEW, java.nio.file.StandardOpenOption.WRITE,
                java.nio.file.LinkOption.NOFOLLOW_LINKS)) {
            require(channel.write(java.nio.ByteBuffer.wrap(raw)) == raw.length, "Incomplete private copy-path intent");
            channel.force(true);
        }
        require(operation.equals(copyPathReview(path, destination, expected)), "Original copy-path review changed");
        localFileButton("Apply reviewed action");
        waitLabel("Completed");
    }

    private void localFileActions(String phase) throws Exception {
        String kind=OriginalFileActions.kind(phase), step=phase.substring(("files-"+kind+"-").length());
        boolean canvas=kind.equals("canvas");
        if (step.equals("seed") || step.equals("seed-renamed")) {
            create(canvas?"New canvas":"New note",step.equals("seed-renamed")?OriginalFileActions.destination(kind):OriginalFileActions.original(kind));
            if (canvas) {
                click("Text",false);
                setText(editable("New text"),OriginalFileActions.NODE);
                click("Collapse right sidebar",false);
            } else inputText(noteBody(),OriginalFileActions.BODY);
            save();
        } else if (step.equals("rename-old") || step.equals("rename-new")) {
            hideKeyboard();
            localDocumentAction("Rename");
            setText(waitNode(node -> APP.equals(string(node.getPackageName())) && node.isEditable()
                && label(node,"Note path",false), "original reviewed rename path"),OriginalFileActions.destination(kind));
            hideKeyboard();
            localFileButton("Review action");
            waitLabel("Awaiting confirmation");
            recordLocalFileFreeze();
        } else if (step.equals("reject-old")) {
            waitLabel("Awaiting confirmation");
            localFileButton("Apply reviewed action"); // One old frozen action only.
            waitNode(node -> OriginalFileActions.reviewedConflict(APP.equals(string(node.getPackageName())),
                string(node.getClassName()), string(node.getText()), string(node.getContentDescription()), node.isEditable()),
                "original reviewed file public REVISION_CONFLICT");
            localFileButton("Check original result"); // Read, never execute again.
            waitLabel("Requires a new review");
            recordLocalFileFreeze();
        } else if (step.equals("cancel-old") || step.equals("delete-cancel")) {
            localFileButton("Cancel");
            waitLabel("Back");
            waitNode(node -> label(node,"Save",false) && !node.isEnabled(), "original clean editor after cancellation");
        } else if (step.equals("rename-apply") || step.equals("delete-apply")) {
            waitLabel("Awaiting confirmation");
            localFileButton("Apply reviewed action");
            waitLabel("Completed");
        } else if (step.equals("delete-cancel-preview") || step.equals("delete-preview")) {
            localDocumentAction("Delete");
            waitLabel("Awaiting confirmation");
            recordLocalFileFreeze();
        } else if (step.equals("reopen") || step.equals("renamed-cold")) {
            clickTitleBar("Files");
            if (step.equals("renamed-cold")) {
                AccessibilityNodeInfo folder=waitNode(node -> label(node,OriginalFileActions.DIRECTORY,false)
                    && node.isEnabled() && fileDrawerRow(node), "owned renamed file directory");
                activate(folder,this::fileDrawerRow);
            }
            String name=step.equals("reopen")?OriginalFileActions.original(kind):"资料😀."+kind;
            AccessibilityNodeInfo file=waitNode(node -> label(node,name,false) && node.isEnabled()
                && fileDrawerRow(node), "owned original local file leaf");
            activate(file,this::fileDrawerRow);
            waitNode(node -> APP.equals(string(node.getPackageName())) && !node.isClickable()
                && label(node,name,false) && titleBarControl(node), "opened original local file title");
            if (canvas) waitLabel(OriginalFileActions.NODE);
            else require(OriginalMarkdownAccessibility.matches(string(noteBody().getText()).replace("\r\n","\n"),
                    OriginalFileActions.UPDATED.replace("\r\n","\n")), "Original local Markdown UI differs after reopening");
        } else {
            require(step.equals("deleted-cold"), "Unknown owned file action");
            waitLabel("Start writing");
            clickTitleBar("Files");
            settleUi();
            require(!visibleLabel(OriginalFileActions.original(kind)) && !visibleLabel("资料😀."+kind),
                "Deleted own file is still in the fresh root listing");
        }
    }

    private void localDocumentAction(String wanted) {
        Predicate<AccessibilityNodeInfo> named = n -> OriginalFileActions.documentAction(
            APP.equals(string(n.getPackageName())),string(n.getClassName()),string(n.getText()),string(n.getContentDescription()),wanted);
        Predicate<AccessibilityNodeInfo> ready = n -> named.test(n)&&n.isEnabled()&&n.isClickable();
        settleUi();long until=SystemClock.uptimeMillis()+3000;int absent=0;boolean observed=false;
        do {
            List<AccessibilityNodeInfo> visible=new ArrayList<>(),summaries=new ArrayList<>();
            for(AccessibilityNodeInfo node:nodes())if(node.isVisibleToUser()) {
                if(named.test(node))visible.add(node);
                if(APP.equals(string(node.getPackageName()))&&node.isClickable()&&label(node,"More actions",false))summaries.add(node);
            }
            require(visible.size()<=1&&summaries.size()<=1,"Ambiguous original document menu; no input sent");
            int expanded=-1;
            if(summaries.size()==1&&Build.VERSION.SDK_INT>=36) {
                int state=summaries.get(0).getExpandedState();
                if(state==AccessibilityNodeInfo.EXPANDED_STATE_FULL||state==AccessibilityNodeInfo.EXPANDED_STATE_PARTIAL)expanded=1;
                else if(state==AccessibilityNodeInfo.EXPANDED_STATE_COLLAPSED)expanded=0;
            }
            if(!visible.isEmpty())require(visible.get(0).isEnabled()&&visible.get(0).isClickable(),"Original document action is disabled; no toggle sent");
            absent=visible.isEmpty()&&summaries.size()==1&&expanded!=1?absent+1:0;
            int decision=OriginalFileActions.menuDecision(visible.size(),expanded,absent);
            progress.append("ORIGINAL_DOCUMENT_MENU actions=").append(visible.size()).append(" expanded=").append(expanded).append(" stable_absent=").append(absent).append('\n');
            if(decision==2){observed=true;break;}
            if(decision==1){clickMenu("More actions");observed=true;break;}
            SystemClock.sleep(150);
        }while(SystemClock.uptimeMillis()<until);
        require(observed,"Original menu state not stable; no toggle or action replayed");
        AccessibilityNodeInfo original=waitNode(ready,"owned document action: "+wanted);activate(original,ready);
    }

    private void localFileButton(String wanted) {
        Predicate<AccessibilityNodeInfo> button = node -> OriginalFileActions.reviewedButton(
            APP.equals(string(node.getPackageName())), string(node.getClassName()), string(node.getText()),
            string(node.getContentDescription()), node.isEnabled(), node.isClickable(), wanted);
        AccessibilityNodeInfo original = waitNode(button, "owned original file action button: " + wanted);
        activate(original, button);
    }

    private void recordLocalFileFreeze() {
        waitLabel("Original operation"); waitLabel("Saved version");
        StringBuilder text=new StringBuilder();
        for (AccessibilityNodeInfo node:nodes()) {
            if (APP.equals(string(node.getPackageName())) && node.isVisibleToUser()) {
                text.append(string(node.getText())).append('\n');
                require(text.length()<=32768,"Original local review AX exceeds its bound");
            }
        }
        String operation=OriginalFileActions.operation(text.toString());
        String expected=OriginalFileActions.expected(text.toString());
        progress.append("ORIGINAL_FILE_FREEZE ").append(operation).append(' ').append(expected).append('\n');
    }

    private void originalProductPairPhase(String phase) throws Exception {
        if (phase.startsWith("pair-note-")) {
            open(NOTE);
            require(OriginalMarkdownAccessibility.matches(string(noteBody().getText()), OriginalProductPairScenario.DESKTOP_NOTE),
                "Actual original Desktop Markdown is not open; no edit sent");
            if (phase.equals("pair-note-return")) {
                inputText(noteBody(), OriginalProductPairScenario.ANDROID_NOTE);
                save();
            }
            return;
        }
        open("peer.canvas");
        AccessibilityNodeInfo text = waitNode(node -> APP.equals(string(node.getPackageName()))
            && !node.isEditable() && string(node.getText()).equals(OriginalProductPairScenario.DESKTOP_CANVAS_TEXT),
            "original Desktop Canvas text, not a protocol-peer fixture");
        waitNode(node -> APP.equals(string(node.getPackageName()))
            && label(node, OriginalProductPairScenario.IMAGE_PATH, false), "original Desktop Canvas image reference");
        if (phase.equals("pair-canvas-return")) {
            // One actual touch selects the existing node, without moving it.
            activate(text);
            click("Properties", false);
            pairProperty("x", OriginalProductPairScenario.DESKTOP_X, OriginalProductPairScenario.ANDROID_X);
            pairProperty("y", OriginalProductPairScenario.DESKTOP_Y, OriginalProductPairScenario.ANDROID_Y);
            pairProperty("Node content", OriginalProductPairScenario.DESKTOP_CANVAS_TEXT, OriginalProductPairScenario.ANDROID_CANVAS_TEXT);
            // The mobile inspector applies input immediately; the separate
            // Save is the actual durable file operation. No fake Apply click.
            click("Collapse right sidebar", false);
            save();
        }
    }

    private void graphAction(String name) {
        settleUi();long until=SystemClock.uptimeMillis()+25_000;
        int absent=0;boolean opened=false,shown=false;
        do {
            List<AccessibilityNodeInfo> actions=new ArrayList<>(),triggers=new ArrayList<>();
            for(AccessibilityNodeInfo node:nodes())if(APP.equals(string(node.getPackageName()))&&node.isClickable()
                &&!node.isEditable()&&node.isEnabled()) {
                if(label(node,name,false)&&within(node,"Canvas operations"))actions.add(node);
                if(node.isVisibleToUser()&&"android.widget.Button".equals(string(node.getClassName()))&&label(node,"Canvas tools",false))triggers.add(node);
            }
            require(actions.size()<=1&&triggers.size()<=1,"Ambiguous original graph action; no input sent");
            int visible=actions.size()==1&&actions.get(0).isVisibleToUser()?1:0,expanded=-1;
            if(triggers.size()==1&&Build.VERSION.SDK_INT>=36) {
                int state=triggers.get(0).getExpandedState();
                if(state==AccessibilityNodeInfo.EXPANDED_STATE_FULL||state==AccessibilityNodeInfo.EXPANDED_STATE_PARTIAL)expanded=1;
                else if(state==AccessibilityNodeInfo.EXPANDED_STATE_COLLAPSED)expanded=0;
            }
            absent=visible==0&&triggers.size()==1&&expanded!=1&&(actions.isEmpty()||expanded==0)?Math.min(absent+1,32):0;
            int decision=OriginalCanvasGraph.actionDecision(visible,triggers.size(),expanded,absent);
            progress.append("ORIGINAL_GRAPH_CONTROL actions=").append(visible).append(" triggers=").append(triggers.size())
                .append(" expanded=").append(expanded).append(" stable_absent=").append(absent).append('\n');
            if(decision==1) { activate(actions.get(0),value->within(value,"Canvas operations"));return; }
            if(!shown&&actions.size()==1&&!actions.get(0).isVisibleToUser()&&expanded!=0) {
                shown=true;require(actions.get(0).performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SHOW_ON_SCREEN.getId()),"Original graph action could not be shown");
            } else if(decision==2&&!opened) {
                opened=true;activate(triggers.get(0));absent=0;
            }
            SystemClock.sleep(150);
        }while(SystemClock.uptimeMillis()<until);
        throw new IllegalStateException("Original graph action not visible; no action retried");
    }

    private AccessibilityNodeInfo graphField(String name) {
        long until=SystemClock.uptimeMillis()+25_000;boolean shown=false;
        do {
            List<AccessibilityNodeInfo> found=new ArrayList<>();
            for(AccessibilityNodeInfo node:nodes())if(APP.equals(string(node.getPackageName()))
                &&node.isEditable()&&node.isEnabled()&&within(node,"Canvas nodes and connections")
                &&OriginalCanvasGraph.field(name,string(node.getText()),label(node,name,false)))found.add(node);
            require(found.size()<=1,"Ambiguous graph field; no input sent");
            if(found.size()==1) {
                AccessibilityNodeInfo node=found.get(0);
                if(node.isVisibleToUser())return node;
                if(!shown) { shown=true;require(node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SHOW_ON_SCREEN.getId()),
                    "Original graph field could not be shown"); }
            }
            SystemClock.sleep(150);
        }while(SystemClock.uptimeMillis()<until);
        throw new IllegalStateException("Original graph field not visible");
    }

    private void graphValue(String name,String value) {
        setText(graphField(name),value);
        waitNode(node->node.isEditable()&&within(node,"Canvas nodes and connections")
            &&OriginalCanvasGraph.field(name,string(node.getText()),label(node,name,false))
            &&(string(node.getText()).equals(value)||string(node.getText()).equals(value+", "+name)),"original graph value after one input");
    }

    private void graphClosePanel() {
        if(visibleLabel("Collapse right sidebar")) {
            AccessibilityNodeInfo close=waitNode(node->APP.equals(string(node.getPackageName()))&&node.isClickable()
                &&label(node,"Collapse right sidebar",false)&&within(node,"Canvas nodes and connections"),"original graph inspector close");
            activate(close,value->within(value,"Canvas nodes and connections"));
            waitNode(node->label(node,"Free canvas",false),"owned graph after closing inspector");
        }
    }

    private void graphNode(String label) {
        graphClosePanel();
        Predicate<AccessibilityNodeInfo> target=value->APP.equals(string(value.getPackageName()))&&!value.isEditable()
            &&label(value,label,false)&&within(value,"Free canvas");
        waitNode(target,"original visible graph node: "+label);settleUi();
        int[][] previous=null,observed=null;int stable=0;
        for(int frame=0;frame<16&&stable<3;frame++) {
            observed=graphHitObservation(target);
            stable=java.util.Arrays.deepEquals(previous,observed)?stable+1:0;
            previous=observed;SystemClock.sleep(32);
        }
        require(stable>=3,"Original graph node/control rectangles did not settle; no touch sent");
        // Refresh once more immediately before input, including descendants.
        int[][] fresh=graphHitObservation(target);
        require(java.util.Arrays.deepEquals(observed,fresh),"Original graph hit observation changed; no touch sent");
        int[][] controls=java.util.Arrays.copyOfRange(fresh,2,fresh.length);
        int[] point=OriginalCanvasGraph.interiorPoint(fresh[0],fresh[1],controls);
        progress.append("ORIGINAL_GRAPH_NODE_TOUCH rectangles=").append(java.util.Arrays.deepToString(fresh))
            .append(" point=").append(java.util.Arrays.toString(point)).append(" single=1\n");
        long start=SystemClock.uptimeMillis();touch(start,start,MotionEvent.ACTION_DOWN,point[0],point[1]);
        SystemClock.sleep(60);touch(start,SystemClock.uptimeMillis(),MotionEvent.ACTION_UP,point[0],point[1]);
    }

    private int[][] graphHitObservation(Predicate<AccessibilityNodeInfo> target) {
        AccessibilityNodeInfo node=uniqueTarget(target),canvas=node;
        for(int depth=0;depth<64&&!label(canvas,"Free canvas",false);depth++) {
            canvas=canvas.getParent();require(canvas!=null,"Original graph viewport is missing");
        }
        require(APP.equals(string(canvas.getPackageName()))&&canvas.isVisibleToUser()&&label(canvas,"Free canvas",false),
            "Original graph viewport is not owned and visible");
        Rect bounds=new Rect(),clip=new Rect();node.getBoundsInScreen(bounds);canvas.getBoundsInScreen(clip);
        require(!bounds.isEmpty()&&!clip.isEmpty(),"Original graph has empty bounds");
        AccessibilityNodeInfo active=ui.getRootInActiveWindow();Rect screen=new Rect();
        require(active!=null&&APP.equals(string(active.getPackageName())),"Original active window is not owned");
        active.getBoundsInScreen(screen);
        require(!screen.isEmpty()&&clip.intersect(screen),"Original graph is outside the active owned window");
        List<int[]> rectangles=new ArrayList<>();
        rectangles.add(new int[]{bounds.left,bounds.top,bounds.right,bounds.bottom});
        rectangles.add(new int[]{Math.max(0,clip.left),Math.max(0,clip.top),clip.right,clip.bottom});
        List<AccessibilityNodeInfo> descendants=new ArrayList<>();descendants.add(node);
        for(int index=0;index<descendants.size();index++) {
            AccessibilityNodeInfo value=descendants.get(index);
            require(APP.equals(string(value.getPackageName())),"Foreign graph descendant; no input sent");
            if(index>0&&value.isVisibleToUser()&&(value.isClickable()||value.isLongClickable()||value.isEditable()
                ||value.isCheckable()||"android.widget.Button".equals(string(value.getClassName())))) {
                Rect control=new Rect();value.getBoundsInScreen(control);
                require(!control.isEmpty()&&rectangles.size()<34,"Unbounded or empty original graph control");
                rectangles.add(new int[]{control.left,control.top,control.right,control.bottom});
            }
            for(int child=0;child<value.getChildCount();child++) {
                AccessibilityNodeInfo next=value.getChild(child);
                if(next!=null) { require(descendants.size()<128,"Original graph descendant bound exceeded");descendants.add(next); }
            }
        }
        // Floating tools can overlap the node without being its descendants.
        for(AccessibilityNodeInfo value:nodes())if(APP.equals(string(value.getPackageName()))&&value.isVisibleToUser()
            &&value.isClickable()&&within(value,"Canvas operations")) {
            Rect control=new Rect();value.getBoundsInScreen(control);
            require(!control.isEmpty()&&rectangles.size()<34,"Unbounded or empty original canvas tool");
            rectangles.add(new int[]{control.left,control.top,control.right,control.bottom});
        }
        return rectangles.toArray(new int[rectangles.size()][]);
    }

    private void graphGeometry(int x,int y) {
        graphValue("x",Integer.toString(x));graphValue("y",Integer.toString(y));
        graphValue("width","120");graphValue("height","100");
    }

    private void graphReference(String action,String dialog,String value) {
        graphAction(action);
        AccessibilityNodeInfo field=waitNode(node->APP.equals(string(node.getPackageName()))&&node.isEditable()
            &&within(node,dialog),"original graph reference input");
        setText(field,value);hideKeyboard();
        AccessibilityNodeInfo add=waitNode(node->APP.equals(string(node.getPackageName()))&&node.isClickable()
            &&node.isEnabled()&&label(node,"Add to canvas",false)&&within(node,dialog),"owned graph reference confirmation");
        activate(add,node->within(node,dialog));
        waitNode(node->label(node,"Node properties",true),"new graph reference properties");
    }

    private void graphMenu(String action) {
        graphAction("More canvas actions");graphAction(action);
    }

    private void graphInspectorAction(String name) {
        long until=SystemClock.uptimeMillis()+25_000;boolean shown=false;
        do {
            List<AccessibilityNodeInfo> found=new ArrayList<>();
            for(AccessibilityNodeInfo node:nodes())if(APP.equals(string(node.getPackageName()))&&node.isClickable()
                &&node.isEnabled()&&label(node,name,false)&&within(node,"Canvas nodes and connections"))found.add(node);
            require(found.size()<=1,"Ambiguous original inspector action; no input sent");
            if(found.size()==1) {
                AccessibilityNodeInfo node=found.get(0);
                if(node.isVisibleToUser()) { activate(node,value->within(value,"Canvas nodes and connections"));return; }
                if(!shown) { shown=true;require(node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SHOW_ON_SCREEN.getId()),"Original inspector action could not be shown"); }
            }
            SystemClock.sleep(150);
        }while(SystemClock.uptimeMillis()<until);
        throw new IllegalStateException("Original inspector action not visible");
    }

    private void originalCanvasGraph(String phase) throws Exception {
        require(OriginalCanvasGraph.phase(phase),"Unknown graph phase");
        String step=phase.substring("graph-".length());boolean save=true;
        switch(step) {
            case "seed":create("New canvas",OriginalCanvasGraph.PATH);break;
            case "open":case "cold":
                open(OriginalCanvasGraph.PATH);waitLabel("Free canvas");save=false;break;
            case "add-text":
                graphAction("Text");
                AccessibilityNodeInfo field=graphField("Node content");activate(field);CompositionIme.awaitTarget(APP);
                long now=SystemClock.uptimeMillis();
                for(int action:new int[]{KeyEvent.ACTION_DOWN,KeyEvent.ACTION_UP})require(ui.injectInputEvent(
                    new KeyEvent(now,SystemClock.uptimeMillis(),action,KeyEvent.KEYCODE_A,0,KeyEvent.META_CTRL_ON),true),"Graph select-all rejected");
                CompositionIme.compose(APP,OriginalCanvasGraph.TEXT+"草稿");
                waitNode(node->APP.equals(string(node.getPackageName()))&&label(node,"Save",false)&&!node.isEnabled(),"Save blocked during actual Canvas composition");
                CompositionIme.compose(APP,OriginalCanvasGraph.TEXT);CompositionIme.confirm(APP);
                waitNode(node->node.isEditable()&&label(node,"Node content",false)
                    &&string(node.getText()).equals(OriginalCanvasGraph.TEXT),"actual confirmed Canvas Chinese composition");
                progress.append("ORIGINAL_GRAPH_IME compose=2 confirm=1 save_during_composition=0\n");
                graphGeometry(0,120);graphClosePanel();break;
            case "add-file":graphReference("Note / image","File or image",OriginalCanvasGraph.FILE);graphGeometry(150,120);graphClosePanel();break;
            case "add-link":graphReference("URL","Web link",OriginalCanvasGraph.URL);graphGeometry(0,240);graphClosePanel();break;
            case "add-group":graphAction("Group");graphValue("Node content",OriginalCanvasGraph.GROUP);graphGeometry(350,0);graphClosePanel();break;
            case "connect":
                graphAction("Connect nodes");graphNode("link: example.invalid");graphNode("file: "+OriginalCanvasGraph.FILE);break;
            case "edge-label":
                graphNode("link: example.invalid");graphAction("Properties");
                graphInspectorAction("example.invalid → 原笔记😀.md");
                graphValue("Connection label",OriginalCanvasGraph.EDGE);graphClosePanel();break;
            case "copy":
                graphNode("text: "+OriginalCanvasGraph.SEED_A);graphAction("Select several");graphNode("text: "+OriginalCanvasGraph.SEED_B);
                graphMenu("Copy");save=false;break;
            case "duplicate":graphMenu("Duplicate");break;
            case "undo-duplicate":case "undo":case "undo-delete":graphAction("Undo");break;
            case "paste":graphMenu("Paste");break;
            case "redo":case "redo-delete":graphAction("Redo");break;
            case "delete":graphNode("link: example.invalid");graphMenu("Delete selected");break;
            case "fit":graphAction("Show all");save=false;break;
            default:throw new IllegalStateException("Unexpected graph action");
        }
        if(save)save();
        progress.append("ORIGINAL_CANVAS_GRAPH_STEP ").append(step).append(" save=").append(save?1:0).append('\n');
    }

    private Predicate<AccessibilityNodeInfo> motionTarget() {
        return node->APP.equals(string(node.getPackageName()))&&!node.isEditable()
            &&label(node,"text: "+OriginalCanvasMotion.NODE,false)&&within(node,"Free canvas");
    }
    private int[][] motionObservation() {
        int[][] previous=null,current=null;int stable=0;
        for(int frame=0;frame<24&&stable<3;frame++) {
            current=graphHitObservation(motionTarget());
            stable=java.util.Arrays.deepEquals(previous,current)?stable+1:0;previous=current;SystemClock.sleep(32);
        }
        require(stable>=3,"Original motion geometry did not settle; no gesture input sent");
        return current;
    }
    private int[][] motionObstacles(int[] clip) {
        List<int[]> boxes=new ArrayList<>();
        for(AccessibilityNodeInfo node:nodes()) {
            if(!APP.equals(string(node.getPackageName()))||!node.isVisibleToUser()||!node.isEnabled())continue;
            boolean world=label(node,"text: "+OriginalCanvasMotion.NODE,false)||label(node,"link: example.invalid",false)
                ||label(node,"Connection: "+OriginalCanvasMotion.EDGE,false);
            boolean control="android.widget.Button".equals(string(node.getClassName()))||node.isEditable()||node.isCheckable()
                ||node.isLongClickable()||node.isClickable()&&"android.view.View".equals(string(node.getClassName()))
                &&!label(node,"Free canvas",false);
            if(!world&&!control)continue;
            Rect bounds=new Rect();node.getBoundsInScreen(bounds);
            if(bounds.isEmpty()||bounds.right<=clip[0]||bounds.left>=clip[2]||bounds.bottom<=clip[1]||bounds.top>=clip[3])continue;
            require(boxes.size()<32,"Original motion obstacle bound exceeded; no gesture input sent");
            boxes.add(new int[]{bounds.left,bounds.top,bounds.right,bounds.bottom});
        }
        require(boxes.size()>=2,"Original motion world obstacles are missing");
        return boxes.toArray(new int[boxes.size()][]);
    }
    private JSONArray motionRows(int[][] values)throws Exception {
        JSONArray result=new JSONArray();for(int[] value:values)result.put(new JSONArray(value));return result;
    }
    private void motionRecord(String phase,String kind,JSONObject value)throws Exception {
        require((OriginalCanvasMotion.phase(phase)||viewPhase(phase))&&(kind.equals("intent")||kind.equals("result")),"Original motion record scope refused");
        File file=new File(getContext().getFilesDir(),phase+"-touch-"+kind+".json");
        require(file.createNewFile(),"Original motion record already exists; no action replayed");
        byte[] raw=(value.toString()+"\n").getBytes("UTF-8");require(raw.length<=16384,"Original motion record bound exceeded");
        try(FileOutputStream output=new FileOutputStream(file)){output.write(raw);output.getFD().sync();}
        progress.append("ORIGINAL_CANVAS_MOTION_RECORD ").append(phase).append(' ').append(kind).append('\n');
    }
    private boolean viewPhase(String phase) {
        for(String step:new String[]{"seed","open","pan","pinch","cancel","takeover","background","cold","inspector"})
            if(("view-"+step).equals(phase))return true;
        return false;
    }
    private String viewDigest(byte[] bytes)throws Exception {
        StringBuilder result=new StringBuilder();
        for(byte value:java.security.MessageDigest.getInstance("SHA-256").digest(bytes))result.append(String.format(java.util.Locale.ROOT,"%02x",value&255));
        return result.toString();
    }
    private Rect viewWebViewFrame() {
        AccessibilityNodeInfo node=uniqueTarget(motionTarget()),webview=node;
        for(int depth=0;depth<64&&!"android.webkit.WebView".equals(string(webview.getClassName()));depth++) {
            webview=webview.getParent();require(webview!=null,"Owned original Canvas WebView ancestor missing");
        }
        require(APP.equals(string(webview.getPackageName()))&&webview.isVisibleToUser()
            &&"android.webkit.WebView".equals(string(webview.getClassName())),"Original view WebView is not owned and visible");
        AccessibilityNodeInfo active=ui.getRootInActiveWindow();
        require(active!=null&&APP.equals(string(active.getPackageName())),"Original view window changed before observation");
        Rect frame=new Rect();webview.getBoundsInScreen(frame);require(!frame.isEmpty(),"Original WebView frame is empty");return frame;
    }
    private void viewCheckpoint(String phase,String stage,String nonce,int[][] expected)throws Exception {
        require(viewPhase(phase)&&(stage.equals("before")||stage.equals("after"))&&nonce.equals(java.util.UUID.fromString(nonce).toString()),"Original view checkpoint scope refused");
        boolean before=stage.equals("before");int[][] sampled=motionObservation();
        require(OriginalCanvasMotion.viewObservationStable(expected,sampled,before),"Original view input target or owned viewport changed before observation");
        expected=sampled;Rect frame=viewWebViewFrame();
        JSONObject value=new JSONObject().put("schema",1).put("scope","canvas-view").put("dispatch_id",nonce)
            .put("phase",phase).put("stage",stage).put("owner",APP).put("webview",new JSONArray(new int[]{frame.left,frame.top,frame.right,frame.bottom}))
            .put("clip",new JSONArray(expected[1])).put("node",new JSONArray(expected[0])).put("recorded_ms",SystemClock.uptimeMillis());
        byte[] raw=(value.toString()+"\n").getBytes("UTF-8");require(raw.length<=2048,"Original view metadata exceeds bound");
        File file=new File(getContext().getFilesDir(),phase+"-"+stage+"-native-view.json");
        require(file.createNewFile(),"Original view observation exists; no replay admitted");
        try(FileOutputStream output=new FileOutputStream(file)){output.write(raw);output.getFD().sync();}
        Bundle signal=new Bundle();signal.putString("owned_canvas_view_ready",nonce+":"+phase+":"+stage);sendStatus(0,signal);
        File acknowledgement=new File(getContext().getFilesDir(),phase+"-"+stage+"-view-ack.json");long until=SystemClock.uptimeMillis()+30000;
        while(!acknowledgement.exists()&&SystemClock.uptimeMillis()<until)SystemClock.sleep(25);
        require(acknowledgement.isFile()&&acknowledgement.length()>0&&acknowledgement.length()<=2048,"Original view observation was not acknowledged; no input retry");
        byte[] body=new byte[(int)acknowledgement.length()];int offset=0;
        try(java.io.FileInputStream input=new java.io.FileInputStream(acknowledgement)){
            while(offset<body.length){int count=input.read(body,offset,body.length-offset);require(count>0,"Original view acknowledgement incomplete");offset+=count;}
            require(input.read()==-1,"Original view acknowledgement changed");
        }
        JSONObject ack=new JSONObject(new String(body,"UTF-8"));
        require(ack.length()==6&&ack.getBoolean("passed")&&nonce.equals(ack.getString("dispatch_id"))&&phase.equals(ack.getString("phase"))
            &&stage.equals(ack.getString("stage"))&&viewDigest(raw).equals(ack.getString("native_sha256"))
            &&ack.getString("renderer_sha256").matches("[0-9a-f]{64}"),"Original view acknowledgement does not match this observation");
        int[][] fresh=motionObservation();
        require(frame.equals(viewWebViewFrame())&&OriginalCanvasMotion.viewObservationStable(expected,fresh,before),
            "Original view input target or owned frame changed during observation; no gesture retry");
        JSONObject checked=new JSONObject().put("schema",1).put("scope","canvas-view-frame-check").put("dispatch_id",nonce)
            .put("phase",phase).put("stage",stage).put("owner",APP).put("native_sha256",viewDigest(raw))
            .put("webview",new JSONArray(new int[]{frame.left,frame.top,frame.right,frame.bottom}))
            .put("before_read",motionRows(expected)).put("after_read",motionRows(fresh)).put("input_target_exact_guard",before);
        byte[] checkedRaw=(checked.toString()+"\n").getBytes("UTF-8");require(checkedRaw.length<=8192,"Original view frame record bound exceeded");
        File checkedFile=new File(getContext().getFilesDir(),phase+"-"+stage+"-native-frame-check.json");
        require(checkedFile.createNewFile(),"Original view frame record exists; no input replay");
        try(FileOutputStream output=new FileOutputStream(checkedFile)){output.write(checkedRaw);output.getFD().sync();}
    }
    private void motionInput(long start,int action,float[][] points,int[] clip,JSONArray events)throws Exception {
        require(points.length>=1&&points.length<=2,"Original motion pointer bound refused");
        MotionEvent.PointerProperties[] ids=new MotionEvent.PointerProperties[points.length];
        MotionEvent.PointerCoords[] coordinates=new MotionEvent.PointerCoords[points.length];
        for(int i=0;i<points.length;i++) {
            require(points[i].length==2&&OriginalCanvasMotion.contains(clip,points[i][0],points[i][1],0),"Original motion pointer outside owned viewport");
            ids[i]=new MotionEvent.PointerProperties();ids[i].id=i;ids[i].toolType=MotionEvent.TOOL_TYPE_FINGER;
            coordinates[i]=new MotionEvent.PointerCoords();coordinates[i].x=points[i][0];coordinates[i].y=points[i][1];
            coordinates[i].pressure=(action&MotionEvent.ACTION_MASK)==MotionEvent.ACTION_UP||(action&MotionEvent.ACTION_MASK)==MotionEvent.ACTION_CANCEL
                ||(action&MotionEvent.ACTION_MASK)==MotionEvent.ACTION_POINTER_UP&&i==1?0:1;coordinates[i].size=1;
        }
        long now=SystemClock.uptimeMillis();MotionEvent event=MotionEvent.obtain(start,now,action,points.length,ids,coordinates,0,0,1,1,0,0,InputDevice.SOURCE_TOUCHSCREEN,0);
        try {
            require(ui.injectInputEvent(event,true),"Original finger event rejected; no input retry");
            JSONArray pointerIds=new JSONArray(),tools=new JSONArray(),observed=new JSONArray();
            for(int i=0;i<event.getPointerCount();i++) {pointerIds.put(event.getPointerId(i));tools.put(event.getToolType(i));observed.put(new JSONArray(new float[]{event.getX(i),event.getY(i)}));}
            events.put(new JSONObject().put("action",event.getActionMasked()).put("index",event.getActionIndex())
                .put("source",event.getSource()).put("ids",pointerIds).put("tools",tools).put("points",observed)
                .put("down_ms",event.getDownTime()).put("time_ms",event.getEventTime()));
        } finally {event.recycle();}
    }
    private void motionMoves(long start,float[] plan,int[] clip,JSONArray events)throws Exception {
        for(int step=1;step<=8;step++) {
            SystemClock.sleep(35);float x=plan[0]+(plan[2]-plan[0])*step/8f,y=plan[1]+(plan[3]-plan[1])*step/8f;
            motionInput(start,MotionEvent.ACTION_MOVE,new float[][]{{x,y}},clip,events);
        }
    }
    private boolean motionHomeAndResume(ComponentName original)throws Exception {
        AccessibilityNodeInfo active=ui.getRootInActiveWindow();require(active!=null&&APP.equals(string(active.getPackageName())),"Original app not foreground before Home");
        long time=SystemClock.uptimeMillis();
        for(int action:new int[]{KeyEvent.ACTION_DOWN,KeyEvent.ACTION_UP})require(ui.injectInputEvent(new KeyEvent(time,SystemClock.uptimeMillis(),action,KeyEvent.KEYCODE_HOME,0),true),"Original Home key rejected");
        long until=SystemClock.uptimeMillis()+10000;boolean background=false;
        do {
            active=ui.getRootInActiveWindow();String owner=active==null?"":string(active.getPackageName());
            if(owner.equals("com.android.launcher3")||owner.equals("com.google.android.apps.nexuslauncher")){background=true;break;}
            SystemClock.sleep(100);
        }while(SystemClock.uptimeMillis()<until);
        require(background,"Actual original Home surface was not observed; no gesture completion sent");
        // The original pointer stream is left to Android's actual window-loss cancellation.
        // No artificial ACTION_CANCEL/UP or touch is sent to the home application.
        SystemClock.sleep(500);getContext().startActivity(new Intent().setComponent(original).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK|Intent.FLAG_ACTIVITY_SINGLE_TOP));
        waitNode(node->APP.equals(string(node.getPackageName()))&&label(node,"text: "+OriginalCanvasMotion.NODE,false)&&within(node,"Free canvas"),"same owned graph after actual Home and resume");
        return background;
    }
    private void originalCanvasMotion(String phase)throws Exception {
        boolean view=viewPhase(phase);require(view||OriginalCanvasMotion.phase(phase),"Original motion phase refused");String step=phase.substring(view?5:7);
        String path=view?"view-original.canvas":OriginalCanvasMotion.PATH;
        if(step.equals("seed")){create("New canvas",path);save();return;}
        if(step.equals("open")||step.equals("cold")){
            if(phase.equals("view-cold")&&arguments.getString("view_cold_window_guard","").equals("yes"))awaitColdInputWindow();
            open(path);waitLabel("Free canvas");waitNode(motionTarget(),"original declared motion node");return;
        }
        graphClosePanel();graphAction("Show all");graphNode("text: "+OriginalCanvasMotion.NODE);settleUi();
        if(step.equals("inspector")){graphAction("Properties");waitNode(node->within(node,"Canvas nodes and connections")&&label(node,"Node properties",true),"original node inspector, read only");return;}
        int[][] observation=motionObservation();int[] bounds=observation[0],clip=observation[1];int[][] controls=java.util.Arrays.copyOfRange(observation,2,observation.length);
        int[][] obstacles=motionObstacles(clip);int[] resize=null;float[] plan;
        if(step.equals("resize")) {
            AccessibilityNodeInfo control=uniqueTarget(node->APP.equals(string(node.getPackageName()))&&node.isClickable()
                &&label(node,"Resize node",false)&&within(node,"text: "+OriginalCanvasMotion.NODE)&&within(node,"Free canvas"));
            Rect box=new Rect();control.getBoundsInScreen(box);resize=new int[]{box.left,box.top,box.right,box.bottom};
        }
        if(step.equals("pan"))plan=OriginalCanvasMotion.pan(clip,obstacles);
        else if(step.equals("pinch"))plan=OriginalCanvasMotion.emptyPair(clip,obstacles);
        else plan=OriginalCanvasMotion.drag(bounds,clip,controls,resize);
        JSONObject intent=new JSONObject().put("schema",1).put("scope",view?"canvas-view":"canvas-motion").put("phase",phase).put("owner",APP)
            .put("node_bounds",new JSONArray(bounds)).put("clip",new JSONArray(clip)).put("controls",motionRows(controls))
            .put("obstacles",motionRows(obstacles)).put("plan",new JSONArray(plan)).put("recorded_ms",SystemClock.uptimeMillis());
        if(resize!=null)intent.put("resize_control",new JSONArray(resize));
        float[] secondary=null;ComponentName resume=null;
        if(step.equals("takeover")) {
            int[][] swept=java.util.Arrays.copyOf(obstacles,obstacles.length+1);swept[obstacles.length]=new int[]{bounds[0],bounds[1],(int)Math.ceil(bounds[2]+plan[2]-plan[0]),(int)Math.ceil(bounds[3]+plan[3]-plan[1])};
            float[] empty=OriginalCanvasMotion.emptyPair(clip,swept);float x=empty[2],y=empty[3];
            require(Math.hypot(x-plan[2],y-plan[3])>=80,"Original second finger separation refused");
            secondary=new float[]{x,y,plan[2]+(x-plan[2])*1.1f,plan[3]+(y-plan[3])*1.1f};
            require(OriginalCanvasMotion.contains(clip,secondary[2],secondary[3],12),"Original second finger end outside viewport");
            intent.put("secondary",new JSONArray(secondary));
        }
        if(step.equals("background")) {
            String activity=arguments.getString("motion_activity","");resume=ComponentName.unflattenFromString(activity);
            require(activity.length()<=300&&resume!=null&&APP.equals(resume.getPackageName()),"Original resume activity is not the owned installed app");intent.put("resume_activity",activity);
        }
        String viewNonce=view?arguments.getString("view_dispatch_id",""):"";
        if(view){intent.put("dispatch_id",viewNonce);viewCheckpoint(phase,"before",viewNonce,observation);}
        motionRecord(phase,"intent",intent);JSONArray events=new JSONArray();long start=SystemClock.uptimeMillis();
        motionInput(start,MotionEvent.ACTION_DOWN,new float[][]{{plan[0],plan[1]}},clip,events);
        boolean background=false,resumed=false;
        if(step.equals("pinch")||step.equals("takeover")) {
            float x1=plan[0],y1=plan[1],x2=plan[2],y2=plan[3],end1x=x1,end1y=y1,end2x=x2,end2y=y2;
            if(step.equals("takeover")){motionMoves(start,plan,clip,events);x1=plan[2];y1=plan[3];x2=secondary[0];y2=secondary[1];end1x=x1;end1y=y1;end2x=secondary[2];end2y=secondary[3];}
            else {float center=(x1+x2)/2;end1x=center+(x1-center)*1.1f;end2x=center+(x2-center)*1.1f;}
            motionInput(start,MotionEvent.ACTION_POINTER_DOWN|(1<<MotionEvent.ACTION_POINTER_INDEX_SHIFT),new float[][]{{x1,y1},{x2,y2}},clip,events);
            for(int frame=1;frame<=8;frame++){SystemClock.sleep(35);motionInput(start,MotionEvent.ACTION_MOVE,new float[][]{{x1+(end1x-x1)*frame/8f,y1+(end1y-y1)*frame/8f},{x2+(end2x-x2)*frame/8f,y2+(end2y-y2)*frame/8f}},clip,events);}
            motionInput(start,MotionEvent.ACTION_POINTER_UP|(1<<MotionEvent.ACTION_POINTER_INDEX_SHIFT),new float[][]{{end1x,end1y},{end2x,end2y}},clip,events);
            float lastX=end1x+8,lastY=end1y+8;require(OriginalCanvasMotion.contains(clip,lastX,lastY,4),"Original remaining finger end refused");
            motionInput(start,MotionEvent.ACTION_MOVE,new float[][]{{lastX,lastY}},clip,events);motionInput(start,MotionEvent.ACTION_UP,new float[][]{{lastX,lastY}},clip,events);
        } else {
            motionMoves(start,plan,clip,events);
            if(step.equals("background")){background=motionHomeAndResume(resume);resumed=true;}
            else motionInput(start,step.equals("cancel")?MotionEvent.ACTION_CANCEL:MotionEvent.ACTION_UP,new float[][]{{plan[2],plan[3]}},clip,events);
        }
        settleUi();int[][] afterObservation=motionObservation();int[] after=afterObservation[0];AccessibilityNodeInfo active=ui.getRootInActiveWindow();
        JSONObject result=new JSONObject().put("schema",1).put("phase",phase).put("owner",APP)
            .put("before_node_bounds",new JSONArray(bounds)).put("after_node_bounds",new JSONArray(after)).put("events",events)
            .put("background_seen",background).put("resumed_owned",resumed).put("owned_root_after",active!=null&&APP.equals(string(active.getPackageName())));
        if(view)result.put("dispatch_id",viewNonce);
        motionRecord(phase,"result",result);
        if(step.equals("move")||step.equals("resize"))save();
        else waitNode(node->APP.equals(string(node.getPackageName()))&&label(node,"Save",false)&&!node.isEnabled(),"view-only/interrupted gesture keeps Save disabled");
        if(view)viewCheckpoint(phase,"after",viewNonce,afterObservation);
    }

    private void awaitColdInputWindow()throws Exception {
        require(arguments.getString("phase","").equals("view-cold"),"Original cold window observation scope refused");
        long until=SystemClock.uptimeMillis()+10000;int stable=0,previous=-1;Rect bounds=new Rect();
        while(SystemClock.uptimeMillis()<until&&stable<3) {
            AccessibilityNodeInfo active=ui.getRootInActiveWindow();AccessibilityWindowInfo found=null;
            if(active!=null&&APP.equals(string(active.getPackageName())))for(AccessibilityWindowInfo window:ui.getWindows()) {
                AccessibilityNodeInfo root=window.getRoot();
                if(window.isActive()&&window.isFocused()&&root!=null&&APP.equals(string(root.getPackageName()))) {
                    require(found==null,"Original cold focused window is ambiguous; no input sent");found=window;
                }
            }
            if(found==null){stable=0;previous=-1;}else {
                Rect current=new Rect();found.getBoundsInScreen(current);
                stable=found.getId()==previous&&bounds.equals(current)&&!current.isEmpty()?stable+1:1;
                previous=found.getId();bounds=current;
            }
            if(stable<3)SystemClock.sleep(100);
        }
        require(stable==3,"Original cold owned input window did not become focused; no input sent");
        JSONObject value=new JSONObject().put("schema",1).put("scope","canvas-view-cold-window").put("owner",APP)
            .put("active_focused",true).put("stable_samples",stable).put("window_id",previous)
            .put("bounds",new JSONArray(new int[]{bounds.left,bounds.top,bounds.right,bounds.bottom}))
            .put("before_any_navigation_input",true).put("recorded_ms",SystemClock.uptimeMillis());
        File file=new File(getContext().getFilesDir(),"view-cold-input-window.json");require(file.createNewFile(),"Original cold window record exists; no input retry");
        try(FileOutputStream output=new FileOutputStream(file)){output.write((value.toString()+"\n").getBytes("UTF-8"));output.getFD().sync();}
    }

    private void pairProperty(String name, String before, String after) {
        AccessibilityNodeInfo field=waitPairProperty(name,before);
        setText(field,after);
        waitPairProperty(name,after);
    }

    private AccessibilityNodeInfo waitPairProperty(String name, String expected) {
        waitingFor="original named Canvas property";
        progress.append("wait: ").append(waitingFor).append('\n');
        long until=SystemClock.uptimeMillis()+25_000;
        boolean shown=false;
        do {
            List<AccessibilityNodeInfo> matches=new ArrayList<>();
            for(AccessibilityNodeInfo node:nodes()) {
                if(APP.equals(string(node.getPackageName())) && node.isEditable() && node.isEnabled()
                    && within(node,"Canvas nodes and connections")
                    && OriginalCanvasProperty.matches(name,expected,string(node.getText()),label(node,name,false))) matches.add(node);
            }
            require(matches.size()<=1,"Ambiguous original Canvas property; no input sent");
            if(matches.size()==1) {
                AccessibilityNodeInfo field=matches.get(0);
                if(field.isVisibleToUser())return field;
                if(!shown) {
                    // Scroll only the exact existing property, then reacquire
                    // its fresh node/value. Never repeat the value mutation.
                    shown=true;
                    require(field.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SHOW_ON_SCREEN.getId()),
                        "Original Canvas property could not be shown; no input sent");
                }
            }
            SystemClock.sleep(200);
        } while(SystemClock.uptimeMillis()<until);
        throw new IllegalStateException("Original Canvas property not visible with its original value");
    }

    private void waitOriginalImageNode() {
        waitNode(node -> string(node.getText()).contains("attachments/")
            || string(node.getContentDescription()).contains("attachments/"), "original image node");
    }

    private void clickMenu(String text) {
        if (text.equals("More canvas actions")) showCanvasTools();
        activate(waitNode(node -> label(node, text, false) && node.isEnabled() && node.isClickable(), "clickable menu: " + text));
    }

    private void showCanvasTools() {
        List<AccessibilityNodeInfo> triggers = new ArrayList<>();
        for (AccessibilityNodeInfo node : nodes()) {
            if (APP.equals(string(node.getPackageName())) && node.isVisibleToUser()
                    && node.isClickable() && label(node, "Canvas tools", false)) triggers.add(node);
            if (APP.equals(string(node.getPackageName())) && node.isVisibleToUser()
                    && label(node, "Canvas operations", false)) return;
        }
        // An older fixed APK or a wide tablet renders the original inline
        // toolbar. No input is sent unless its exact narrow trigger is seen.
        require(triggers.size() <= 1, "Ambiguous canvas tools trigger; no input sent");
        if (triggers.isEmpty()) return;
        require(triggers.get(0).isEnabled(), "Canvas tools are unavailable during composition");
        activate(triggers.get(0));
        waitNode(node -> APP.equals(string(node.getPackageName())) && node.isVisibleToUser()
            && label(node, "Canvas operations", false), "expanded shared Canvas operations");
    }

    private boolean visibleLabel(String text) {
        for (AccessibilityNodeInfo node : nodes()) {
            if (APP.equals(string(node.getPackageName())) && node.isVisibleToUser() && label(node, text, false)) return true;
        }
        return false;
    }

    private void canvasToolsState(boolean trigger, boolean toolbar) {
        waitNode(node -> APP.equals(string(node.getPackageName())) && node.isVisibleToUser()
            && label(node, trigger ? "Canvas tools" : "Canvas operations", false)
            && visibleCanvasTrigger() == trigger && visibleLabel("Canvas operations") == toolbar,
            "responsive owned Canvas tools at the original width");
    }

    private boolean visibleCanvasTrigger() {
        // The wide inline area's accessible group name is also Canvas tools.
        // Only the actual clickable phone button establishes trigger mode.
        for (AccessibilityNodeInfo node : nodes()) {
            if (APP.equals(string(node.getPackageName())) && node.isVisibleToUser() && node.isClickable()
                && "android.widget.Button".equals(string(node.getClassName())) && label(node,"Canvas tools",false)) return true;
        }
        return false;
    }

    private boolean titleBarControl(AccessibilityNodeInfo node) {
        AccessibilityNodeInfo parent = node.getParent();
        return parent != null && APP.equals(string(parent.getPackageName()))
            && descendantLabel(parent, "Main navigation") && descendantLabel(parent, "Settings");
    }

    private void clickTitleBar(String text) {
        AccessibilityNodeInfo node = waitNode(value -> APP.equals(string(value.getPackageName()))
            && label(value, text, false) && value.isEnabled() && value.isClickable()
            && titleBarControl(value), "workspace title bar: " + text);
        activate(node, this::titleBarControl);
    }

    private void clickFormatting(String text) {
        final String scope = "Markdown formatting toolbar";
        // The editor's selection bubble exposes the same formatting labels.
        // Address the expanded shared toolbar by its actual accessible container.
        AccessibilityNodeInfo node = waitNode(value -> APP.equals(string(value.getPackageName()))
            && label(value, text, false) && value.isEnabled() && value.isClickable()
            && within(value, scope), "expanded formatting toolbar: " + text);
        activate(node, scope);
    }

    private boolean within(AccessibilityNodeInfo node, String container) {
        for (int depth = 0; node != null && depth < 32; depth++, node = node.getParent())
            if (APP.equals(string(node.getPackageName())) && label(node, container, false)) return true;
        return false;
    }

    private void chooseOriginalImage() {
        // API36 routes image GET_CONTENT through the real Photo Picker first.
        // Owned screenshots/AX trees identify both the standalone photopicker
        // and providers.media.module variants and their More action. Android
        // CTS also uses overflow -> Browse to reach
        // DocumentsUI: platform/cts commit afa92427, PhotoPickerUiUtils.java.
        AccessibilityNodeInfo picker=waitNode(node -> documentsUi(node) || photoPicker(node), "system image or document picker");
        if (photoPicker(picker)) {
            activate(waitNode(node -> photoPicker(node) && (label(node,"More",false) || label(node,"More options",false)),
                "observed Photo Picker overflow"));
            activate(waitNode(node -> photoPicker(node)
                && (label(node,"Browse",false) || label(node,"Browse...",false) || label(node,"Browse…",false)),
                "observed Photo Picker Browse… documents action"));
        }
        // Select the owned original through the actual provider, never inject
        // a URI, index user media, or grant broad media/storage permissions.
        waitNode(this::documentsUi, "system document picker");
        activate(waitNode(node -> documentsUi(node) && label(node, "Show roots", false), "system picker roots"));
        // A reopened picker can still expose the current Downloads breadcrumb
        // while its drawer animates. Select only the named sidebar root.
        activate(waitNode(node -> documentsUi(node) && label(node, "Downloads", false) && withinDocumentRoots(node),
            "owned Downloads sidebar root"), this::withinDocumentRoots);
        waitForDocumentRootsClosed();
        activate(waitNode(this::originalImageRow, "owned original PNG document row"));
        waitNode(node -> APP.equals(string(node.getPackageName())) && label(node, "Back", false), "return from original system picker");
    }

    private boolean photoPicker(AccessibilityNodeInfo node) {
        String name=string(node.getPackageName());
        return "com.google.android.photopicker".equals(name)
            || "com.google.android.providers.media.module".equals(name);
    }
    private boolean withinDocumentRoots(AccessibilityNodeInfo node) {
        for (int depth=0;node!=null && depth<32;depth++,node=node.getParent()) {
            if (!documentsUi(node)) return false;
            if (string(node.getViewIdResourceName()).endsWith(":id/roots_list")) return true;
        }
        return false;
    }
    private void waitForDocumentRootsClosed() {
        waitingFor="system picker sidebar closed";
        progress.append("wait: ").append(waitingFor).append('\n');
        long until=SystemClock.uptimeMillis()+25000;
        do {
            boolean open=false;
            for (AccessibilityNodeInfo node:nodes())
                if (documentsUi(node) && node.isVisibleToUser()
                    && string(node.getViewIdResourceName()).endsWith(":id/roots_list")) open=true;
            if (!open) return;
            SystemClock.sleep(150);
        } while (SystemClock.uptimeMillis()<until);
        throw new IllegalStateException("System picker sidebar stayed open; no file tapped");
    }
    private boolean originalImageRow(AccessibilityNodeInfo node) {
        if (!documentsUi(node)) return false;
        if (label(node,"opennexus-ci-original.png",false)) return true;
        // The observed provider grid exposes the exact filename followed by
        // comma-delimited size/date metadata on its directory row. Its separate
        // "Preview the file ..." action is not a selection target.
        AccessibilityNodeInfo parent=node.getParent();
        return string(node.getContentDescription()).startsWith("opennexus-ci-original.png, ")
            && parent!=null && string(parent.getPackageName()).equals(string(node.getPackageName()))
            && string(parent.getViewIdResourceName()).endsWith(":id/dir_list");
    }

    private boolean fileDrawerRow(AccessibilityNodeInfo node) {
        if (!APP.equals(string(node.getPackageName())) || !node.isClickable()
            || !"android.widget.Button".equals(string(node.getClassName()))) return false;
        // The landing page may expose a recent-note button with the same name
        // while the drawer is loading. Only the actual Files/New note/Close
        // header identifies the shared file tree; never tap a covered card.
        for (int depth = 0; node != null && depth < 8; depth++, node = node.getParent()) {
            for (int child = 0; child < node.getChildCount(); child++) {
                AccessibilityNodeInfo header = node.getChild(child);
                if (header == null || header.getChildCount() > 4) continue;
                boolean files = false, create = false, close = false;
                for (int item = 0; item < header.getChildCount(); item++) {
                    AccessibilityNodeInfo control = header.getChild(item);
                    if (control == null || !APP.equals(string(control.getPackageName()))) continue;
                    files |= label(control, "Files", false) && !control.isClickable();
                    create |= label(control, "New note", false) && control.isClickable();
                    close |= label(control, "Close", false) && control.isClickable();
                }
                if (files && create && close) return true;
            }
        }
        return false;
    }

    private boolean visibleFilePanel() {
        for(AccessibilityNodeInfo node:nodes())if(node.isVisibleToUser()&&node.isEnabled()
            &&label(node,"Close",false)&&fileDrawerRow(node))return true;
        return false;
    }
    private void waitFilePageReady(String path) {
        // The title bar exists before boot's asynchronous Native list returns.
        // Observe that original data (or an already open editor) before one tap;
        // geometry stability alone is not a completed cold-start observation.
        long until=SystemClock.uptimeMillis()+25_000;
        do {
            AccessibilityNodeInfo active=ui.getRootInActiveWindow();
            if(active!=null&&APP.equals(string(active.getPackageName()))) {
                List<AccessibilityNodeInfo> observed=nodes();int titles=0;boolean markdown=false,canvas=false;
                for(AccessibilityNodeInfo node:observed)if(APP.equals(string(node.getPackageName()))&&node.isVisibleToUser()&&node.isEnabled()) {
                    Rect bounds=new Rect();node.getBoundsInScreen(bounds);if(bounds.isEmpty())continue;
                    String text=string(node.getText()).toLowerCase(java.util.Locale.ROOT);
                    if(!node.isClickable()&&"android.widget.TextView".equals(string(node.getClassName()))&&titleBarControl(node)
                        &&(text.endsWith(".md")||text.endsWith(".canvas")))titles++;
                    markdown|=node.isEditable()&&label(node,"Markdown note body",false);
                    canvas|="android.widget.Image".equals(string(node.getClassName()))&&label(node,"Node connections",false);
                }
                // A first document opened from the cold landing has no Back
                // history. Its own title plus real editor/scene still proves
                // readiness; the landing title alone does not.
                if(titles==1&&markdown!=canvas) {
                    progress.append("ORIGINAL_CURRENT_DOCUMENT_READY titles=1 markdown=").append(markdown?1:0)
                        .append(" canvas=").append(canvas?1:0).append(" no_back_required=1\n");
                    progress.append("ORIGINAL_FILE_PAGE_READY target=").append(path).append(" editor=1\n");return;
                }
                for(AccessibilityNodeInfo node:observed)if(node.isVisibleToUser()&&node.isEnabled()
                    &&node.isClickable()&&APP.equals(string(node.getPackageName()))) {
                    boolean editor=titleBarControl(node)&&label(node,"Back",false);
                    boolean file="android.widget.Button".equals(string(node.getClassName()))&&label(node,path,false);
                    if(editor||file) {
                        progress.append("ORIGINAL_FILE_PAGE_READY target=").append(path)
                            .append(" editor=").append(editor?1:0).append('\n');return;
                    }
                }
            }
            SystemClock.sleep(150);
        }while(SystemClock.uptimeMillis()<until);
        throw new IllegalStateException("Original Native file data did not become ready; no file-menu input sent");
    }
    private void open(String path) {
        waitFilePageReady(path);
        if(!visibleFilePanel())clickTitleBar("Files");
        AccessibilityNodeInfo row = waitNode(node -> label(node, path, false)
            && node.isEnabled() && fileDrawerRow(node), "file drawer row: " + path);
        activate(row, this::fileDrawerRow);
        final String name = path.substring(path.lastIndexOf('/') + 1);
        // The actual opened title is the navigation result, independently of
        // whether a separate Back control is present in the current AX tree.
        waitNode(node -> APP.equals(string(node.getPackageName())) && !node.isClickable()
            && label(node, name, false) && titleBarControl(node), "opened document title in the owned workspace: " + name);
    }
    private void save() {
        // Save is in the visible editor toolbar. Injecting Back to hide an
        // input window that is already closing can instead leave the editor,
        // especially after unmounting the Canvas property field. Tap the
        // freshly observed real action; do not navigate as a side effect.
        progress.append("save: actual visible toolbar action, no Back injection\n");
        click("Save", false);
        waitLabel("Saved");
    }

    private void beforeImageSave(String phase) throws java.io.IOException {
        if (!"yes".equals(arguments.getString("image_checkpoint"))) return;
        require(phase.equals("rich-image") || phase.equals("canvas-image"), "Unexpected image checkpoint");
        waitNode(node -> APP.equals(string(node.getPackageName())) && label(node,"Save",false)
            && node.isEnabled() && node.isClickable(), "enabled Save after original image import");
        awaitImageObservation(phase, "save");
    }

    private void awaitImageObservation(String phase, String stage) throws java.io.IOException {
        require((phase.equals("rich-image") || phase.equals("canvas-image"))
            && (stage.equals("save") || phase.equals("rich-image") && stage.equals("editor")), "Unexpected image observation");
        // Keep this same instrumentation alive while the runner reads the
        // original native receipt and actual rendered image. The generic dirty
        // label predates image insertion and cannot establish import readiness.
        File root=getContext().getNoBackupFilesDir();
        File ready=new File(root,"owned-"+phase+"-"+stage+".ready");
        require(ready.createNewFile(),"Original image checkpoint already exists");
        try (FileOutputStream out=new FileOutputStream(ready)) {
            out.write("ready\n".getBytes(java.nio.charset.StandardCharsets.UTF_8));out.getFD().sync();
        }
        File proceed=new File(root,"owned-"+phase+"-"+stage+".proceed");
        waitingFor="read-only original image readiness: "+phase+" "+stage;
        long until=SystemClock.uptimeMillis()+45000;
        while (!proceed.isFile() && SystemClock.uptimeMillis()<until) SystemClock.sleep(100);
        byte[] originalSignal=proceed.isFile() && proceed.length()==8 ? java.nio.file.Files.readAllBytes(proceed.toPath()) : new byte[0];
        progress.append("original image marker: ").append(stage).append(" length=")
            .append(proceed.isFile()?proceed.length():-1).append(" bytes=")
            .append(java.util.Arrays.toString(originalSignal)).append('\n');
        require(proceed.isFile() && java.util.Arrays.equals(originalSignal,
            "proceed\n".getBytes(java.nio.charset.StandardCharsets.UTF_8)),"Original image/save observation missing; no Save sent");
        progress.append("original image readiness observed: ").append(stage).append('\n');
    }
    private void waitNotesLanding() {
        waitNode(node -> APP.equals(string(node.getPackageName())) && label(node, "Start writing", false),
            "owned notes landing heading (not the drafts tab New note action)");
        waitNode(node -> APP.equals(string(node.getPackageName())) && label(node, "Notes in this vault", false),
            "original saved notes on the owned landing");
    }
    private void waitLabel(String text) { waitNode(node -> label(node, text, false), "label: " + text); }
    private void click(String text, boolean prefix) {
        if (!prefix && (text.equals("Text") || text.equals("Properties"))) showCanvasTools();
        AccessibilityNodeInfo node = waitNode(value -> label(value, text, prefix) && value.isEnabled(), "enabled action: " + text);
        progress.append("tap: ").append(text).append('\n');
        activate(node);
    }
    private static String string(CharSequence value) { return value == null ? "" : value.toString(); }
    private static boolean label(AccessibilityNodeInfo node, String text, boolean prefix) {
        String actual = string(node.getText()), description = string(node.getContentDescription());
        // Android WebView exposes an editable ARIA name as hint text.
        String hint = Build.VERSION.SDK_INT >= 26 ? string(node.getHintText()) : "";
        return actual.equals(text) || description.equals(text) || hint.equals(text)
            || prefix && (actual.startsWith(text + " ") || description.startsWith(text + " "));
    }

    private AccessibilityNodeInfo noteBody() {
        return waitNode(node -> APP.equals(string(node.getPackageName())) && node.isEditable()
            && label(node, "Markdown note body", false), "visible owned Markdown body (not file search)");
    }

    private boolean editorContainsText(AccessibilityNodeInfo root, String text) {
        if (!APP.equals(string(root.getPackageName())) || !root.isEditable()
            || !label(root, "Markdown note body", false) || !root.isVisibleToUser()) return false;
        List<AccessibilityNodeInfo> nodes = new ArrayList<>();
        nodes.add(root);
        for (int index = 0; index < nodes.size() && index < 200; index++) {
            AccessibilityNodeInfo node = nodes.get(index);
            if (APP.equals(string(node.getPackageName())) && node.isVisibleToUser()
                && string(node.getText()).contains(text)) return true;
            for (int child = 0; child < node.getChildCount(); child++) {
                AccessibilityNodeInfo value = node.getChild(child);
                if (value != null) nodes.add(value);
            }
        }
        return false;
    }

    private AccessibilityNodeInfo editable(String original) {
        return waitNode(node -> APP.equals(string(node.getPackageName())) && node.isEditable()
            && string(node.getText()).equals(original), "original Canvas property text");
    }

    private void setText(AccessibilityNodeInfo node, String value) {
        progress.append("set text: ").append(value.length()).append(" UTF-16 units\n");
        node.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
        Bundle text = new Bundle();
        text.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value);
        require(node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, text), "Accessibility text input rejected");
        SystemClock.sleep(250);
    }

    private void inputText(AccessibilityNodeInfo node, String value) throws Exception {
        require(APP.equals(string(node.getPackageName())) && node.isEditable(), "Refusing text outside the owned editor");
        progress.append("IME: commit ").append(value.length()).append(" original UTF-16 units\n");
        activateNoteBody(node);
        CompositionIme.awaitTarget(APP);
        long now = SystemClock.uptimeMillis();
        // Select the actual editor document through its normal keyboard handler.
        // Accessibility ACTION_SET_TEXT on WebView contenteditable flattens breaks.
        for (int action : new int[] { KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP }) {
            require(ui.injectInputEvent(new KeyEvent(now, SystemClock.uptimeMillis(), action,
                KeyEvent.KEYCODE_A, 0, KeyEvent.META_CTRL_ON), true), "Original editor select-all rejected");
        }
        CompositionIme.commit(APP, value);
        SystemClock.sleep(250);
    }

    private void activate(AccessibilityNodeInfo node) {
        activate(node, (Predicate<AccessibilityNodeInfo>) null);
    }

    private void activate(AccessibilityNodeInfo node, String container) {
        activate(node, container == null ? null : value -> within(value, container));
    }

    private void activate(AccessibilityNodeInfo node, Predicate<AccessibilityNodeInfo> scope) {
        // WebView accepting ACTION_CLICK does not prove that a user tap reached its handler.
        // Send exactly one real tap to the freshly observed target; never replay a write.
        // A WebView virtual ID can change when a read-only list finishes loading.
        // Reacquire the exact unique semantic target before sending any input.
        final String expectedPackage = string(node.getPackageName()), expectedClass = string(node.getClassName());
        final String expectedText = string(node.getText()), expectedDescription = string(node.getContentDescription());
        final String expectedHint = Build.VERSION.SDK_INT >= 26 ? string(node.getHintText()) : "";
        final String expectedId = string(node.getViewIdResourceName());
        final boolean namedEditable = node.isEditable() && (!expectedHint.isEmpty() || !expectedDescription.isEmpty());
        final String accessibleName = !expectedHint.isEmpty() ? expectedHint : expectedDescription;
        require(!expectedText.isEmpty() || !expectedDescription.isEmpty() || !expectedHint.isEmpty() || !expectedId.isEmpty(), "Cannot reacquire an unnamed target");
        // A named editor's value/placeholder is mutable during editor hydration.
        // Its accessible name, role, package and optional container identify it;
        // file/content assertions remain separate from locating the input control.
        Predicate<AccessibilityNodeInfo> sameTarget = value -> expectedPackage.equals(string(value.getPackageName()))
            && (namedEditable
                // During contenteditable hydration WebView can move the same
                // ARIA name between hint and description or replace its virtual
                // class. Require its editable role and exact accessible name,
                // rather than a transient representation of that name/value.
                ? value.isEditable() && label(value, accessibleName, false)
                    && (expectedId.isEmpty() || expectedId.equals(string(value.getViewIdResourceName())))
                : expectedClass.equals(string(value.getClassName())) && expectedText.equals(string(value.getText()))
                    && expectedDescription.equals(string(value.getContentDescription()))
                    && expectedId.equals(string(value.getViewIdResourceName()))
                    && (Build.VERSION.SDK_INT < 26 || expectedHint.equals(string(value.getHintText()))))
            && (scope == null || scope.test(value));
        progress.append("target identity: ").append(namedEditable ? "editable ARIA " + accessibleName : expectedClass).append('\n');
        tapUniqueTarget(sameTarget);
    }

    private void activateNoteBody() {
        activateNoteBody(noteBody());
    }

    private void activateNoteBody(AccessibilityNodeInfo observed) {
        require(APP.equals(string(observed.getPackageName())) && observed.isEditable()
            && label(observed, "Markdown note body", false) && observed.isVisibleToUser(),
            "Refusing focus outside the observed owned Markdown body");
        // Empty rich contenteditable nodes can leave the AX tree while idle.
        // Focus the freshly observed named editor before checking stable tap
        // bounds. No text is sent here; exact role and InputConnection ownership
        // are still required by the following actions.
        // Mode changes replace the Source textarea asynchronously. Never focus
        // that retained virtual node; re-read the unique current editor first.
        settleUi();
        AccessibilityNodeInfo current = uniqueTarget(value -> APP.equals(string(value.getPackageName()))
            && value.isEditable() && value.isVisibleToUser() && value.isEnabled()
            && label(value, "Markdown note body", false));
        // Some WebViews refuse AX focus on empty content. The single physical
        // tap below still targets the fresh editor and input requires its own InputConnection.
        if (!current.isFocused()) current.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
        // The requested semantic name is known by the caller. Do not infer it
        // from a soon-to-be-replaced virtual node or retain its resource id.
        progress.append("tap target: owned Markdown note body editable role\n");
        tapUniqueTarget(value -> APP.equals(string(value.getPackageName())) && value.isEditable()
            && label(value, "Markdown note body", false));
    }

    private void tapUniqueTarget(Predicate<AccessibilityNodeInfo> sameTarget) {
        settleUi();
        AccessibilityNodeInfo node;
        node = uniqueTarget(sameTarget);
        Rect bounds = new Rect(); node.getBoundsInScreen(bounds);
        Rect previous = new Rect(bounds);
        int stable = 0;
        for (int frame = 0; frame < 12 && stable < 3; frame++) {
            SystemClock.sleep(32);
            node = uniqueTarget(sameTarget);
            node.getBoundsInScreen(bounds);
            stable = bounds.equals(previous) ? stable + 1 : 0;
            previous.set(bounds);
        }
        require(stable >= 3, "Observed UI target did not reach stable screen bounds");
        require(node.isVisibleToUser() && node.isEnabled() && !bounds.isEmpty(), "UI target has no visible enabled bounds");
        progress.append("single touch bounds: ").append(bounds.toShortString()).append('\n');
        long time = SystemClock.uptimeMillis();
        touch(time, time, MotionEvent.ACTION_DOWN, bounds.centerX(), bounds.centerY());
        SystemClock.sleep(60);
        touch(time, SystemClock.uptimeMillis(), MotionEvent.ACTION_UP, bounds.centerX(), bounds.centerY());
    }

    private AccessibilityNodeInfo uniqueTarget(Predicate<AccessibilityNodeInfo> sameTarget) {
        long until = SystemClock.uptimeMillis() + 2000;
        do {
            List<AccessibilityNodeInfo> found = new ArrayList<>();
            for (AccessibilityNodeInfo candidate : nodes())
                if (candidate.isVisibleToUser() && candidate.isEnabled() && sameTarget.test(candidate)) found.add(candidate);
            require(found.size() <= 1, "Original semantic target is ambiguous; no input sent");
            if (found.size() == 1) return found.get(0);
            SystemClock.sleep(50);
        } while (SystemClock.uptimeMillis() < until);
        throw new IllegalStateException("Original semantic target is missing; no input sent");
    }

    private void settleUi() {
        try { ui.waitForIdle(250, 5000); }
        catch (java.util.concurrent.TimeoutException error) {
            throw new IllegalStateException("Accessibility did not reach an idle frame; no tap or write replayed", error);
        }
    }

    private void drag(float x, float y, float endX, float endY, boolean cancel) {
        long start = SystemClock.uptimeMillis();
        touch(start, start, MotionEvent.ACTION_DOWN, x, y);
        for (int step = 1; step <= 8; step++) {
            SystemClock.sleep(35);
            touch(start, SystemClock.uptimeMillis(), MotionEvent.ACTION_MOVE,
                x + (endX - x) * step / 8, y + (endY - y) * step / 8);
        }
        touch(start, SystemClock.uptimeMillis(), cancel ? MotionEvent.ACTION_CANCEL : MotionEvent.ACTION_UP, endX, endY);
    }

    private void touch(long start, long when, int action, float x, float y) {
        // A touchscreen source alone leaves the short obtain() overload's
        // tool type unknown. DocumentsUI's selection router distinguishes
        // finger input: use the actual finger pointer properties as well.
        MotionEvent.PointerProperties pointer=new MotionEvent.PointerProperties();
        pointer.id=0;pointer.toolType=MotionEvent.TOOL_TYPE_FINGER;
        MotionEvent.PointerCoords point=new MotionEvent.PointerCoords();
        point.x=x;point.y=y;point.pressure=action==MotionEvent.ACTION_UP || action==MotionEvent.ACTION_CANCEL ? 0 : 1;point.size=1;
        MotionEvent event=MotionEvent.obtain(start,when,action,1,new MotionEvent.PointerProperties[]{pointer},
            new MotionEvent.PointerCoords[]{point},0,0,1,1,0,0,InputDevice.SOURCE_TOUCHSCREEN,0);
        try {
            require(event.getPointerCount() == 1 && event.getPointerId(0) == 0
                && event.getToolType(0) == MotionEvent.TOOL_TYPE_FINGER
                && event.getSource() == InputDevice.SOURCE_TOUCHSCREEN, "Unexpected injected finger event shape");
            boolean accepted=ui.injectInputEvent(event,true);
            progress.append("ORIGINAL_TOUCH_RESULT action=").append(event.getActionMasked()).append(" accepted=").append(accepted)
                .append(" down_ms=").append(event.getDownTime()).append(" time_ms=").append(event.getEventTime()).append('\n');
            require(accepted,"Touch injection rejected");
        } finally { event.recycle(); }
    }

    private boolean keyboardVisible() {
        for (AccessibilityWindowInfo window : ui.getWindows())
            if (window.getType() == AccessibilityWindowInfo.TYPE_INPUT_METHOD) return true;
        return false;
    }

    private void hideKeyboard() {
        if (!keyboardVisible()) return;
        pressBack();
        long until = SystemClock.uptimeMillis() + 3000;
        while (keyboardVisible() && SystemClock.uptimeMillis() < until) SystemClock.sleep(100);
        require(!keyboardVisible(), "IME did not release the Back key");
    }

    private void pressBack() {
        long start = SystemClock.uptimeMillis();
        require(ui.injectInputEvent(new KeyEvent(start, start, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_BACK, 0), true), "Back key down rejected");
        SystemClock.sleep(60);
        require(ui.injectInputEvent(new KeyEvent(start, SystemClock.uptimeMillis(), KeyEvent.ACTION_UP, KeyEvent.KEYCODE_BACK, 0), true), "Back key up rejected");
    }

    private AccessibilityNodeInfo waitNode(Predicate<AccessibilityNodeInfo> predicate) {
        return waitNode(predicate, "observed UI state");
    }

    private AccessibilityNodeInfo waitNode(Predicate<AccessibilityNodeInfo> predicate, String description) {
        waitingFor = description;
        progress.append("wait: ").append(description).append('\n');
        long until = SystemClock.uptimeMillis() + 25_000;
        do {
            for (AccessibilityNodeInfo node : nodes()) if (node.isVisibleToUser() && predicate.test(node)) return node;
            SystemClock.sleep(200);
        } while (SystemClock.uptimeMillis() < until);
        if (closedSyncRead) throw new IllegalStateException("Closed peer read target timed out");
        if (privatePhaseNamespace() != null) throw new IllegalStateException("Private Note UI target timed out");
        throw new IllegalStateException("UI target timed out\n" + tree());
    }

    protected List<AccessibilityNodeInfo> nodes() {
        List<AccessibilityNodeInfo> found = new ArrayList<>();
        // WebView may otherwise return the pre-dialog virtual-node snapshot.
        // This clears only the test client's accessibility cache, not app data.
        if (Build.VERSION.SDK_INT >= 34) ui.clearCache();
        AccessibilityNodeInfo root = ui.getRootInActiveWindow();
        if (root != null) found.add(root);
        for (int index = 0; index < found.size() && found.size() < 3000; index++) {
            AccessibilityNodeInfo node = found.get(index);
            for (int child = 0; child < node.getChildCount(); child++) {
                AccessibilityNodeInfo value = node.getChild(child); if (value != null) found.add(value);
            }
        }
        return found;
    }

    private String tree() {
        StringBuilder text = new StringBuilder();
        if (ui != null) for (AccessibilityNodeInfo node : nodes()) text.append(node.getClassName()).append(" | ")
            .append(node.getText()).append(" | ").append(node.getContentDescription())
            .append(" | editable=").append(node.isEditable()).append(" visible=").append(node.isVisibleToUser())
            .append(" enabled=").append(node.isEnabled()).append(" focused=").append(node.isFocused())
            .append(" hint=").append(Build.VERSION.SDK_INT>=26 ? node.getHintText() : "")
            .append(" id=").append(node.getViewIdResourceName()).append('\n');
        return text.toString();
    }
    private static void require(boolean condition, String message) { if (!condition) throw new IllegalStateException(message); }
}
