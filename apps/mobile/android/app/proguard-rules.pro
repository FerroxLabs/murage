# Release shrinking and obfuscation rules. Each rule names the source line that needs it.
# Evidence sweep of src/main/java: no @JavascriptInterface, no addJavascriptInterface, no
# Class.forName or java.lang.reflect use, no Gson or Serializable/Parcelable models (JSON is
# hand-built org.json). The only name-sensitive code is the Capacitor plugin below.
# Firebase, ML Kit, Play Integrity, AndroidX and Capacitor ship their own consumer rules.

# MainActivity.java:47 registerPlugin(ShellPlugin.class); ShellPlugin.java:25 @CapacitorPlugin(name = "MurageShell").
# Capacitor's PluginHandle reads the class annotation and the @PluginMethod annotations at runtime.
-keepattributes *Annotation*
-keep @com.getcapacitor.annotation.CapacitorPlugin class com.murage.mobile.ShellPlugin { *; }

# ShellPlugin.java:89,105,136,158,167 @PluginMethod state/scan/open/remove/openTailscale: the web layer
# calls these by method name through the Capacitor bridge, so the names must survive renaming.
-keepclassmembers class com.murage.mobile.ShellPlugin {
    @com.getcapacitor.PluginMethod public <methods>;
}

# Readable crash reports in Play Console.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
