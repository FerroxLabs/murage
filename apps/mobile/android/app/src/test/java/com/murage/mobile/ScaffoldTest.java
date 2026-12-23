package com.murage.mobile;

import static org.junit.Assert.assertEquals;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import org.json.JSONObject;
import org.junit.Test;

public class ScaffoldTest {
    @Test
    public void buildsTheMurageApp() throws Exception {
        byte[] versions = Files.readAllBytes(Paths.get("../../contract/store-versions.json"));
        JSONObject android = new JSONObject(new String(versions, StandardCharsets.UTF_8)).getJSONObject("android");
        assertEquals("com.murage.mobile", BuildConfig.APPLICATION_ID);
        assertEquals(android.getString("versionName"), BuildConfig.VERSION_NAME);
        assertEquals(android.getInt("versionCode"), BuildConfig.VERSION_CODE);
    }
}
