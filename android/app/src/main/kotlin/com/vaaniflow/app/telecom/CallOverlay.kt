package com.vaaniflow.app.telecom

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.provider.Settings
import android.telecom.Call
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.WindowManager
import android.widget.TextView
import com.vaaniflow.app.R
import kotlin.math.abs

/**
 * A floating "Give to AI" pill over the phone's own call screen, while a call rings for the owner
 * or the owner is talking. Dragging moves it up or down; a tap hands the call to the AI. Needs
 * "Display over other apps", which the app grants itself over adb (the notification has the same
 * button where the phone doesn't show overlays, e.g. over the lock screen).
 */
object CallOverlay {
    private const val TAG = "CallOverlay"
    private var view: TextView? = null
    private var callId: String? = null
    private var params: WindowManager.LayoutParams? = null

    /** Main thread. Shows, moves to another call or hides the pill to match the calls now. */
    fun update(context: Context) {
        val target = CallRegistry.snapshot().firstOrNull { entry ->
            val state = CallRegistry.androidState(entry.call)
            !CallRegistry.isAiOwned(entry.callId) &&
                (state == Call.STATE_ACTIVE || (state == Call.STATE_RINGING && entry.call.details.callDirection == Call.Details.DIRECTION_INCOMING))
        }
        if (target == null || !Settings.canDrawOverlays(context)) {
            hide()
            return
        }
        callId = target.callId
        if (view == null) show(context.applicationContext)
    }

    fun hide() {
        val v = view ?: return
        runCatching { (v.context.getSystemService(Context.WINDOW_SERVICE) as WindowManager).removeView(v) }
        view = null
        callId = null
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun show(context: Context) {
        val wm = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
        fun dp(v: Float) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, context.resources.displayMetrics).toInt()
        val pill = TextView(context).apply {
            text = "✦  Give to AI"
            setTextColor(0xFFFFFFFF.toInt())
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            setPadding(dp(22f), dp(12f), dp(22f), dp(12f))
            background = GradientDrawable().apply {
                cornerRadius = dp(28f).toFloat()
                setColor(context.getColor(R.color.brand))
            }
            elevation = dp(6f).toFloat()
            contentDescription = text
        }
        val lp = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            y = params?.y ?: dp(120f)
        }
        var downY = 0f
        var startY = 0
        var moved = false
        pill.setOnTouchListener { v, e ->
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> { downY = e.rawY; startY = lp.y; moved = false }
                MotionEvent.ACTION_MOVE -> {
                    val dy = (e.rawY - downY).toInt()
                    if (abs(dy) > dp(8f)) moved = true
                    if (moved) { lp.y = (startY + dy).coerceAtLeast(0); runCatching { wm.updateViewLayout(v, lp) } }
                }
                MotionEvent.ACTION_UP -> if (!moved) {
                    callId?.let(CallActions::handToAi)
                    hide()
                }
            }
            true
        }
        runCatching { wm.addView(pill, lp) }
            .onSuccess { view = pill; params = lp }
            .onFailure { Log.w(TAG, "overlay refused", it) }
    }
}
