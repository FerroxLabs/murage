package com.murage.mobile;

import android.content.Intent;
import android.icu.text.MeasureFormat;
import android.icu.util.Measure;
import android.icu.util.MeasureUnit;
import android.net.Uri;
import android.provider.Settings;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import androidx.appcompat.app.AlertDialog;

/** Owned by WorkspaceActivity; plain native widgets never pass through a WebView. */
final class PhoneJobCardDialog {
    private final WorkspaceActivity activity;
    private final AlertDialog dialog;
    private final LinearLayout content;
    private PhoneJobCardModel model;

    PhoneJobCardDialog(WorkspaceActivity activity, PhoneJobCardModel model) {
        this.activity = activity; this.model = model;
        content = new LinearLayout(activity); content.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(24 * activity.getResources().getDisplayMetrics().density);
        content.setPadding(padding, padding, padding, padding);
        ScrollView scroll = new ScrollView(activity); scroll.addView(content);
        dialog = new AlertDialog.Builder(activity).setView(scroll).setCancelable(false).create();
        render();
    }
    void show() { dialog.show(); }
    void dismiss() { model.dismiss(); dialog.dismiss(); }
    void replace(PhoneJobCardModel next) { model.dismiss(); model = next; render(); }
    private void render() {
        content.removeAllViews();
        PhoneJobCardModel displayed = model;
        switch (model.state()) {
            case OFFER: case WAITING:
                label(model.bot, 22);
                label(activity.getString(capability(model.capability, false)), 18);
                if (model.workspace != null) label(model.workspace, 14);
                label(requestText(), 16);
                for (String destination : model.destinations) label(destination, 16);
                for (PhoneJobCardModel.Detail detail : model.details) {
                    String value = detail.localized ? detailString("phone_detail_" + detail.value.substring(1)) : detail.value;
                    label(detailString(detail.key) + ": " + value, 16);
                }
                Button allow = button(R.string.phone_allow, v -> choose(displayed, true));
                Button notNow = button(R.string.phone_not_now, v -> choose(displayed, false));
                allow.setEnabled(model.state() == PhoneJobCardModel.State.OFFER);
                notNow.setEnabled(model.state() == PhoneJobCardModel.State.OFFER);
                break;
            case NOTICE:
                label(model.bot, 22);
                label(activity.getString(model.noticeTitle), 18);
                if (model.workspace != null) label(model.workspace, 14);
                switch (model.notice) {
                    case PERMISSION:
                        label(activity.getString(R.string.phone_clock_permission), 16);
                        label(activity.getString(R.string.phone_clock_enable, model.bot), 16);
                        button(R.string.phone_settings, v -> activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:" + activity.getPackageName()))));
                        break;
                    case CONNECTION:
                        label(activity.getString(R.string.phone_clock_connection), 16);
                        label(activity.getString(R.string.phone_clock_connect, model.bot), 16);
                        break;
                    case CONSENT: case FAILED:
                        label(activity.getString(model.notice == PhoneJobRunner.AlarmNotice.CONSENT
                            ? R.string.phone_clock_consent : R.string.phone_clock_failed), 16);
                        label(activity.getString(R.string.phone_clock_manual), 16);
                        break;
                    case DELIVERY: break;
                }
                button(R.string.phone_clock_close, v -> displayed.close());
                break;
            case USED:
                label(activity.getString(R.string.phone_job_used, model.bot,
                    activity.getString(capability(model.capability, true))), 14);
                if (model.workspace != null) label(model.workspace, 14);
                button(R.string.phone_done, v -> displayed.close());
                break;
            case HANDLED:
                label(activity.getString(R.string.phone_job_handled), 18);
                button(R.string.phone_done, v -> displayed.close());
                break;
            case DISMISSED: break;
        }
    }
    private String requestText() {
        if (model.alarmTime != null) {
            java.text.DateFormat time = android.text.format.DateFormat.getTimeFormat(activity);
            time.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
            return activity.getString(R.string.phone_alarm_request, time.format(model.alarmTime));
        }
        if (model.timerUnits == null) return model.say;
        MeasureUnit[] units = {MeasureUnit.HOUR, MeasureUnit.MINUTE, MeasureUnit.SECOND};
        java.util.List<Measure> values = new java.util.ArrayList<>();
        for (int i = 0; i < units.length; i++) {
            if (model.timerUnits[i] != 0) values.add(new Measure(model.timerUnits[i], units[i]));
        }
        MeasureFormat format = MeasureFormat.getInstance(activity.getResources().getConfiguration().getLocales().get(0),
            MeasureFormat.FormatWidth.WIDE);
        return activity.getString(R.string.phone_timer_request, format.formatMeasures(values.toArray(new Measure[0])));
    }
    private String detailString(String key) {
        return activity.getString(activity.getResources().getIdentifier(key, "string", activity.getPackageName()));
    }
    private void choose(PhoneJobCardModel displayed, boolean allow) {
        if (model != displayed) return;
        model.choose(allow); render();
    }
    private void label(String text, float size) {
        TextView label = new TextView(activity);
        label.setText(text); // String only: no Html, links, or styled spans.
        label.setTextSize(size);
        label.setPadding(0, 0, 0, Math.round(12 * activity.getResources().getDisplayMetrics().density));
        content.addView(label);
    }
    private Button button(int text, View.OnClickListener action) {
        Button button = new Button(activity);
        button.setText(text); button.setOnClickListener(action); content.addView(button);
        return button;
    }
    private static int capability(String value, boolean used) {
        switch (value) {
            case "calendar": return used ? R.string.phone_job_used_calendar : R.string.phone_calendar;
            case "reminders": return used ? R.string.phone_job_used_reminders : R.string.phone_job_reminders;
            case "contacts": return used ? R.string.phone_job_used_contacts : R.string.phone_contacts;
            case "location": return used ? R.string.phone_job_used_location : R.string.phone_location;
            case "alarms": return used ? R.string.phone_job_used_alarms : R.string.phone_alarms;
            case "messages": return used ? R.string.phone_job_used_messages : R.string.phone_messages;
            case "calls": return used ? R.string.phone_job_used_calls : R.string.phone_calls;
            default: throw new IllegalArgumentException("Unknown phone capability");
        }
    }
}
