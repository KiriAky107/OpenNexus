import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import javax.tools.ForwardingJavaFileManager;
import javax.tools.JavaFileManager;
import javax.tools.JavaFileObject;
import javax.tools.SimpleJavaFileObject;
import javax.tools.ToolProvider;

/** Test the original entry source with controlled framework and base callbacks. */
public class ReleaseSyncCopyPathLocalEntryCheck {
    private static final String OWNER = "cc.kronecker.opennexus.testdriver.";

    private static JavaFileObject source(String name, String text) {
        return new SimpleJavaFileObject(URI.create("mem:///" + name.replace('.', '/') + ".java"), JavaFileObject.Kind.SOURCE) {
            @Override public CharSequence getCharContent(boolean ignore) { return text; }
        };
    }

    public static void main(String[] args) throws Exception {
        var compiler = ToolProvider.getSystemJavaCompiler();
        Map<String, ByteArrayOutputStream> classes = new HashMap<>();
        try (var files = compiler.getStandardFileManager(null, null, StandardCharsets.UTF_8)) {
            var memory = new ForwardingJavaFileManager<JavaFileManager>(files) {
                @Override public JavaFileObject getJavaFileForOutput(
                        Location location, String name, JavaFileObject.Kind kind, javax.tools.FileObject origin) {
                    if (kind != JavaFileObject.Kind.CLASS || classes.containsKey(name)) throw new IllegalStateException();
                    var bytes = new ByteArrayOutputStream();
                    classes.put(name, bytes);
                    return new SimpleJavaFileObject(URI.create("mem:///" + name.replace('.', '/') + ".class"), kind) {
                        @Override public OutputStream openOutputStream() { return bytes; }
                    };
                }
            };
            var units = new ArrayList<JavaFileObject>();
            files.getJavaFileObjectsFromPaths(List.of(Path.of(args[0]))).forEach(units::add);
            units.add(source("android.os.Bundle", """
                package android.os;
                public class Bundle extends java.util.HashMap<String,Object> {
                    public void putString(String key, String value) { put(key, value); }
                }
                """));
            units.add(source("android.content.Context", """
                package android.content;
                public record Context(String getPackageName) {}
                """));
            units.add(source("android.view.accessibility.AccessibilityNodeInfo", """
                package android.view.accessibility;
                public class AccessibilityNodeInfo {}
                """));
            units.add(source(OWNER + "RuntimeProbe", """
                package cc.kronecker.opennexus.testdriver;
                import android.os.Bundle;
                import android.content.Context;
                import android.view.accessibility.AccessibilityNodeInfo;
                public class RuntimeProbe {
                    static final String OWN = "cc.kronecker.opennexus.testdriver";
                    String target = OWN, result, mode = "ok";
                    Bundle admitted;
                    int starts, terminal, exit = -1;
                    RuntimeProbe(boolean signed) { if (!signed) throw new AssertionError(); }
                    protected String privatePhaseNamespace() { return null; }
                    public Context getContext() { return new Context(OWN); }
                    public Context getTargetContext() { return new Context(target); }
                    public void onCreate(Bundle value) { admitted = value; }
                    public void onStart() {
                        starts++;
                        if ("status".equals(mode)) sendStatus(0, admitted);
                        Bundle completion = new Bundle();
                        completion.put("phase", admitted.get("phase"));
                        completion.putString("stream", "raw".equals(mode) ? "private" :
                            "OPENNEXUS_SIGNED_COPY_PATH_LOCAL_REVIEW_COMPLETED\\n");
                        finish(0, completion);
                    }
                    protected java.util.List<AccessibilityNodeInfo> nodes() { return java.util.List.of(); }
                    public void sendStatus(int code, Bundle value) { throw new AssertionError("status forwarded"); }
                    public void finish(int code, Bundle value) {
                        if (value.size() != 1) throw new AssertionError("result width");
                        terminal++; exit = code; result = (String) value.get("stream");
                    }
                }
                """));
            units.add(source(OWNER + "Controlled", """
                package cc.kronecker.opennexus.testdriver;
                import android.os.Bundle;
                public class Controlled {
                    static void need(boolean value) { if (!value) throw new AssertionError(); }
                    public static void run() {
                        for (String phase : new String[] {ReleaseSyncCopyPathLocalRuntimeProbe.DELETE,
                                                           ReleaseSyncCopyPathLocalRuntimeProbe.MOVE}) {
                            var entry = new ReleaseSyncCopyPathLocalRuntimeProbe();
                            var input = new Bundle(); input.putString("phase", phase);
                            entry.onCreate(input); input.putString("phase", "other");
                            entry.onStart(); entry.onStart();
                            need(entry.starts == 1 && entry.terminal == 1 && entry.exit == 0);
                            need(ReleaseSyncCopyPathLocalRuntimeProbe.OK.equals(entry.result));
                        }
                        for (String invalid : new String[] {"other", "extra", "target", "raw", "status", "duplicate"}) {
                            var entry = new ReleaseSyncCopyPathLocalRuntimeProbe();
                            var input = new Bundle(); input.putString("phase", "other".equals(invalid)
                                ? invalid : ReleaseSyncCopyPathLocalRuntimeProbe.DELETE);
                            if ("extra".equals(invalid)) input.put("private", 1);
                            if ("target".equals(invalid)) entry.target = "foreign";
                            entry.mode = invalid;
                            entry.onCreate(input);
                            if ("duplicate".equals(invalid)) entry.onCreate(input);
                            entry.onStart();
                            need(entry.starts == ("raw".equals(invalid) || "status".equals(invalid) ? 1 : 0));
                            need(entry.terminal == 1 && entry.exit == 1);
                            need(ReleaseSyncCopyPathLocalRuntimeProbe.FAILED.equals(entry.result));
                        }
                    }
                }
                """));
            if (!compiler.getTask(null, memory, null, List.of("-proc:none", "-encoding", "UTF-8"), null, units).call())
                throw new IllegalStateException("Copy-path entry compilation failed");
        }
        var loader = new ClassLoader(ClassLoader.getPlatformClassLoader()) {
            @Override protected Class<?> findClass(String name) throws ClassNotFoundException {
                var output = classes.get(name);
                if (output == null) throw new ClassNotFoundException(name);
                byte[] bytes = output.toByteArray();
                return defineClass(name, bytes, 0, bytes.length);
            }
        };
        loader.loadClass(OWNER + "Controlled").getMethod("run").invoke(null);
        System.out.println("Copy-path entry: 8 controlled cases passed");
    }
}
