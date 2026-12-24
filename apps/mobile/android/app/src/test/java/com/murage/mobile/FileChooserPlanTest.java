package com.murage.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.murage.mobile.FileChooserPlan.Kind;
import java.io.File;
import java.io.IOException;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/** The web contract: Camera = image/* + capture, Photos = image/*, Files = anything else. */
public class FileChooserPlanTest {
    @Rule public TemporaryFolder cache = new TemporaryFolder();

    @Test public void imageCaptureOpensTheCamera() {
        assertEquals(Kind.CAMERA, FileChooserPlan.kind(true, new String[] {"image/*"}));
    }

    @Test public void imagesWithoutCaptureOpenThePhotoPicker() {
        assertEquals(Kind.PHOTOS, FileChooserPlan.kind(false, new String[] {"image/*"}));
        assertEquals(Kind.PHOTOS, FileChooserPlan.kind(false, new String[] {"image/png, image/jpeg"}));
    }

    @Test public void noAcceptOrNonImageAcceptKeepsTheSystemChooser() {
        assertEquals(Kind.FILES, FileChooserPlan.kind(false, new String[0]));
        assertEquals(Kind.FILES, FileChooserPlan.kind(false, new String[] {""}));
        assertEquals(Kind.FILES, FileChooserPlan.kind(false, null));
        assertEquals(Kind.FILES, FileChooserPlan.kind(true, new String[] {"application/pdf"}));
        assertEquals(Kind.FILES, FileChooserPlan.kind(false, new String[] {"image/*", ".pdf"}));
        assertEquals(Kind.FILES, FileChooserPlan.kind(true, new String[0]));
    }

    @Test public void acceptMatchingIgnoresCaseAndSpaces() {
        assertTrue(FileChooserPlan.imagesOnly(new String[] {" IMAGE/PNG "}));
        assertFalse(FileChooserPlan.imagesOnly(new String[] {"video/*"}));
    }

    @Test public void staleCaptureFilesGoAndFreshOnesStay() throws IOException {
        File old = FileChooserPlan.newCaptureFile(cache.getRoot());
        File fresh = FileChooserPlan.newCaptureFile(cache.getRoot());
        long now = 10L * FileChooserPlan.STALE_MS;
        assertTrue(old.setLastModified(now - FileChooserPlan.STALE_MS - 1000));
        assertTrue(fresh.setLastModified(now - 1000));
        assertEquals(1, FileChooserPlan.deleteStale(cache.getRoot(), now));
        assertFalse(old.exists());
        assertTrue(fresh.exists());
        assertEquals(0, FileChooserPlan.deleteStale(cache.newFolder("empty"), now));
    }

    @Test public void cameraOnlyOnTheWorkspacePage() {
        String[] images = {"image/*"};
        assertEquals(Kind.CAMERA, FileChooserPlan.kind(true, images, true));
        assertEquals(Kind.PHOTOS, FileChooserPlan.kind(true, images, false));
        assertEquals(Kind.PHOTOS, FileChooserPlan.kind(false, images, true));
        assertEquals(Kind.PHOTOS, FileChooserPlan.kind(false, images, false));
        assertEquals(Kind.FILES, FileChooserPlan.kind(true, new String[] {"application/pdf"}, true));
        assertEquals(Kind.FILES, FileChooserPlan.kind(true, new String[0], false));
    }

    @Test public void emptyOrMissingCaptureFileIsNeverDelivered() throws IOException {
        File empty = FileChooserPlan.newCaptureFile(cache.getRoot());
        assertFalse(FileChooserPlan.hasContent(empty));
        assertFalse(FileChooserPlan.hasContent(null));
        assertFalse(FileChooserPlan.hasContent(new File(cache.getRoot(), "nope.jpg")));
        java.nio.file.Files.write(empty.toPath(), new byte[] {1});
        assertTrue(FileChooserPlan.hasContent(empty));
    }

    @Test public void savedCapturePathMustSitInTheCaptureFolder() throws IOException {
        File file = FileChooserPlan.newCaptureFile(cache.getRoot());
        assertEquals(file, FileChooserPlan.captureFileAt(cache.getRoot(), file.getPath()));
        assertEquals(null, FileChooserPlan.captureFileAt(cache.getRoot(), null));
        assertEquals(null, FileChooserPlan.captureFileAt(cache.getRoot(), ""));
        assertEquals(null, FileChooserPlan.captureFileAt(cache.getRoot(), new File(cache.getRoot(), "x.jpg").getPath()));
        assertEquals(null, FileChooserPlan.captureFileAt(cache.getRoot(), file.getPath() + "/../../x.jpg"));
    }

    @Test public void deleteAllClearsTheCaptureFolder() throws IOException {
        FileChooserPlan.newCaptureFile(cache.getRoot());
        FileChooserPlan.newCaptureFile(cache.getRoot());
        assertEquals(2, FileChooserPlan.deleteAll(cache.getRoot()));
        assertEquals(0, FileChooserPlan.deleteAll(cache.getRoot()));
        assertEquals(0, FileChooserPlan.deleteAll(cache.newFolder("none")));
    }

    @Test public void captureFilesLiveUnderTheCaptureFolderOnly() throws IOException {
        File file = FileChooserPlan.newCaptureFile(cache.getRoot());
        assertEquals(new File(cache.getRoot(), FileChooserPlan.CAPTURE_DIR), file.getParentFile());
        assertTrue(file.getName().endsWith(".jpg"));
    }
}
