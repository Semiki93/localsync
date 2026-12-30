package app.localsync

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.view.View
import android.view.animation.PathInterpolator
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

fun Context.dp(value: Number) = (value.toFloat() * resources.displayMetrics.density + 0.5f).toInt()

/** Phone and PC as two halves. They only close once both sides have said yes. */
class JointView(context: Context) : View(context) {
    enum class Shape(val gap: Float, val tilt: Float) { APART(12f, 0f), ASKING(12f, 0f), JOINED(-1.5f, 0f), BROKEN(9f, 5f) }

    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val phone = Path().apply {
        moveTo(32f, 8f); lineTo(54f, 8f); lineTo(54f, 23.1f)
        arcTo(43.7f, 23f, 61.7f, 41f, -81.4f, 162.8f, false)
        lineTo(54f, 56f); lineTo(32f, 56f)
        arcTo(22f, 36f, 42f, 56f, 90f, 90f, false)
        arcTo(22f, 8f, 42f, 28f, 180f, 90f, false)
        close()
    }
    private val pc = Path().apply {
        moveTo(58f, 8f); lineTo(88f, 8f)
        arcTo(78f, 8f, 98f, 28f, -90f, 90f, false)
        arcTo(78f, 36f, 98f, 56f, 0f, 90f, false)
        lineTo(58f, 56f); lineTo(58f, 44.4f)
        arcTo(41.1f, 19f, 67.1f, 45f, 72.5f, -145f, false)
        close()
    }
    private val ease = PathInterpolator(0.16f, 1f, 0.3f, 1f)
    private var animator: ValueAnimator? = null
    private var gap = Shape.APART.gap
    private var tilt = 0f
    private var reach = 0f
    private val screen = context.getColor(R.color.shell)
    private val phoneColor = context.getColor(R.color.mint)
    private val pcColor = context.getColor(R.color.gold)

    var shape = Shape.APART
        set(value) {
            if (field == value) return
            field = value
            animateShape()
        }

    private fun animateShape() {
        animator?.cancel()
        reach = 0f
        if (!isAttachedToWindow || !ValueAnimator.areAnimatorsEnabled()) {
            gap = shape.gap
            tilt = shape.tilt
            invalidate()
            return
        }
        val fromGap = gap
        val fromTilt = tilt
        val asking = shape == Shape.ASKING
        animator = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = if (asking) 1600 else 600
            if (asking) repeatCount = ValueAnimator.INFINITE
            interpolator = null
            addUpdateListener {
                val t = it.animatedFraction
                if (asking) {
                    gap = shape.gap
                    tilt = 0f
                    // Out for the first half, back for the second.
                    reach = if (t < 0.55f) ease.getInterpolation(min(1f, t / 0.45f)) else 1f - ease.getInterpolation((t - 0.55f) / 0.45f)
                } else {
                    val e = ease.getInterpolation(t)
                    gap = fromGap + (shape.gap - fromGap) * e
                    tilt = fromTilt + (shape.tilt - fromTilt) * e
                }
                invalidate()
            }
            start()
        }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        animateShape()
    }

    override fun onDetachedFromWindow() {
        animator?.cancel()
        super.onDetachedFromWindow()
    }

    override fun onVisibilityAggregated(visible: Boolean) {
        super.onVisibilityAggregated(visible)
        if (visible) animator?.resume() else animator?.pause()
    }

    override fun onMeasure(width: Int, height: Int) = setMeasuredDimension(resolveSize(context.dp(176), width), resolveSize(context.dp(94), height))

    override fun onDraw(canvas: Canvas) {
        val scale = height / 64f
        canvas.translate((width - 120 * scale) / 2, 0f)
        canvas.scale(scale, scale)

        canvas.save()
        canvas.translate(-gap + reach * 14, 0f)
        canvas.rotate(-tilt, 38f, 32f)
        paint.color = phoneColor
        canvas.drawPath(phone, paint)
        paint.color = screen
        canvas.drawRoundRect(30f, 17f, 43f, 47f, 3f, 3f, paint)
        canvas.restore()

        canvas.save()
        canvas.translate(gap, 0f)
        canvas.rotate(tilt, 78f, 32f)
        paint.color = pcColor
        canvas.drawPath(pc, paint)
        paint.color = screen
        canvas.drawRoundRect(73f, 19f, 91f, 32f, 2.5f, 2.5f, paint)
        canvas.drawRoundRect(78f, 36f, 86f, 39f, 1.5f, 1.5f, paint)
        canvas.restore()
    }
}

/** Every cell is a file (or a small group), filled once the PC has verified it. */
class MosaicView(context: Context) : View(context) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val cell = RectF()
    private var files: Array<Category> = emptyArray()
    private var position = 0
    private val colors = Category.entries.associateWith { it.color(context) }

    fun set(files: Array<Category>, position: Int) {
        if (files.size != this.files.size) requestLayout()
        if (files === this.files && position == this.position) return
        this.files = files
        this.position = position
        invalidate()
    }

    private val perCell get() = max(1, ceil(files.size / 144f).toInt())
    private val cells get() = ceil(files.size / perCell.toFloat()).toInt()
    private val step get() = context.dp(if (cells <= 36) 30 else 19)

    override fun onMeasure(widthSpec: Int, heightSpec: Int) {
        val width = MeasureSpec.getSize(widthSpec)
        val columns = max(1, width / step)
        setMeasuredDimension(width, ceil(cells / columns.toFloat()).toInt() * step)
    }

    override fun onDraw(canvas: Canvas) {
        val columns = max(1, width / step)
        val gap = context.dp(3).toFloat()
        val radius = context.dp(4).toFloat()
        val left = (width - columns.coerceAtMost(max(cells, 1)) * step + gap) / 2
        for (i in 0 until cells) {
            val first = i * perCell
            val count = min(perCell, files.size - first)
            val done = ((position - first).toFloat() / count).coerceIn(0f, 1f)
            val x = left + (i % columns) * step
            val y = (i / columns) * step.toFloat()
            val color = colors.getValue(files[first])
            cell.set(x, y, x + step - gap, y + step - gap)
            paint.color = Color.argb(if (position in first until first + count) 120 else 56, Color.red(color), Color.green(color), Color.blue(color))
            canvas.drawRoundRect(cell, radius, radius, paint)
            if (done > 0) {
                paint.color = color
                canvas.save()
                canvas.clipRect(cell.left, cell.bottom - cell.height() * done, cell.right, cell.bottom)
                canvas.drawRoundRect(cell, radius, radius, paint)
                canvas.restore()
            }
        }
    }
}

fun Category.color(context: Context) = context.getColor(
    when (this) {
        Category.PHOTO -> R.color.photo
        Category.VIDEO -> R.color.video
        Category.AUDIO -> R.color.audio
        Category.DOCUMENT -> R.color.document
        Category.CONTACT -> R.color.contact
    },
)

val Category.icon
    get() = when (this) {
        Category.PHOTO -> R.drawable.ic_photo
        Category.VIDEO -> R.drawable.ic_video
        Category.AUDIO -> R.drawable.ic_audio
        Category.DOCUMENT -> R.drawable.ic_document
        Category.CONTACT -> R.drawable.ic_contact
    }

fun plural(n: Int, one: String) = "%,d %s".format(n, if (n == 1) one else "${one}s")
