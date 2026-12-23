package com.murage.mobile;

import java.io.File;
import java.io.IOException;
import java.util.Locale;

/**
 * Which native surface answers a page's file input. The web contract: Camera is
 * accept="image/*" capture, Photos is accept="image/*" without capture, Files has no
 * accept (or a non-image one). Pure Java so it is unit-tested without a device.
 */
final class FileChooserPlan {
    enum Kind { CAMERA, PHOTOS, FILES }

    /** Capture files live only here, under the app cache; the FileProvider exposes only this folder. */
    static final String CAPTURE_DIR = "capture";
    static final long STALE_MS = 24L * 60 * 60 * 1000;

    private FileChooserPlan() { }

    static Kind kind(boolean captureEnabled, String[] acceptTypes) {
        if (!imagesOnly(acceptTypes)) return Kind.FILES;
        return captureEnabled ? Kind.CAMERA : Kind.PHOTOS;
    }

    /**
     * Same as {@link #kind(boolean, String[])}, but the camera route is taken only when
     * {@code workspacePage} is true (the WebView's main-frame URL is the saved workspace origin);
     * anywhere else a capture input falls to the photo picker. Known limit: Android does not say
     * which frame asked, so a frame inside the workspace page can still request the camera; the
     * user must still press the shutter.
     */
    static Kind kind(boolean captureEnabled, String[] acceptTypes, boolean workspacePage) {
        return kind(captureEnabled && workspacePage, acceptTypes);
    }

    /** True when the capture file exists and holds at least one byte; an empty shot is never delivered. */
    static boolean hasContent(File file) {
        return file != null && file.isFile() && file.length() > 0;
    }

    /** The file a saved instance state names, only when it sits directly in the capture folder; otherwise null. */
    static File captureFileAt(File cacheDir, String path) {
        if (path == null || path.isEmpty()) return null;
        File file = new File(path);
        File dir = new File(cacheDir, CAPTURE_DIR);
        String name = file.getName();
        if (name.equals(".") || name.equals("..")) return null;
        return dir.equals(file.getParentFile()) ? file : null;
    }

    /** Deletes every file in the capture folder; returns how many went. */
    static int deleteAll(File cacheDir) {
        File[] files = new File(cacheDir, CAPTURE_DIR).listFiles();
        int deleted = 0;
        if (files == null) return 0;
        for (File file : files) {
            if (file.isFile() && file.delete()) deleted++;
        }
        return deleted;
    }

    /** True when the accept list is non-empty and every entry is an image type ("image/*", "image/png"). */
    static boolean imagesOnly(String[] acceptTypes) {
        if (acceptTypes == null) return false;
        boolean any = false;
        for (String entry : acceptTypes) {
            if (entry == null) continue;
            for (String part : entry.split(",")) {
                String type = part.trim().toLowerCase(Locale.ROOT);
                if (type.isEmpty()) continue;
                if (!type.startsWith("image/")) return false;
                any = true;
            }
        }
        return any;
    }

    /** A new empty .jpg in the capture folder, created if needed. */
    static File newCaptureFile(File cacheDir) throws IOException {
        File dir = new File(cacheDir, CAPTURE_DIR);
        if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) throw new IOException("no capture folder");
        return File.createTempFile("capture-", ".jpg", dir);
    }

    /** Deletes capture files last modified more than a day before now; returns how many went. */
    static int deleteStale(File cacheDir, long now) {
        File[] files = new File(cacheDir, CAPTURE_DIR).listFiles();
        int deleted = 0;
        if (files == null) return 0;
        for (File file : files) {
            if (file.isFile() && now - file.lastModified() > STALE_MS && file.delete()) deleted++;
        }
        return deleted;
    }
}
