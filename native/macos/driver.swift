import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

let backgroundMode = CommandLine.arguments.contains("--background")
// Opt-in for a visible, PID-bound workflow. Focus is not evidence of human input.
let cooperative = backgroundMode && ProcessInfo.processInfo.environment["SCREENDIVE_COOPERATIVE"] == "1"
let focusWhenIdle = cooperative && ProcessInfo.processInfo.environment["SCREENDIVE_FOCUS_ON_IDLE"] == "1"
let focusForType = cooperative && ProcessInfo.processInfo.environment["SCREENDIVE_FOCUS_FOR_TYPE"] == "1"
let persistentCursor = backgroundMode && ProcessInfo.processInfo.environment["SCREENDIVE_PERSISTENT_CURSOR"] == "1"
let MAGIC_TAG: Int64 = 0x5344_4956  // "SDIV"

final class SafetyController {
  static let shared = SafetyController()
  private let lock = NSLock()
  private var _aborted = false
  private var _quietUntil: CFAbsoluteTime = 0
  private var _quietGen: UInt64 = 0
  private var _busy = false
  private var lastEscTime: CFAbsoluteTime = 0
  private var lastHumanPt: CGPoint?
  var eventTap: CFMachPort?
  private var lastActivity = ProcessInfo.processInfo.systemUptime
  private var activityGeneration: UInt64 = 0
  private var heldKeys = 0
  private var heldButtons = 0

  // Retain only activity timing and counts. Never store input text or key codes.
  func activity(_ type: CGEventType, repeating: Bool) {
    lock.lock(); defer { lock.unlock() }
    switch type {
    case .keyDown where !repeating: heldKeys += 1
    case .keyUp: heldKeys = max(0, heldKeys - 1)
    case .leftMouseDown, .rightMouseDown, .otherMouseDown: heldButtons += 1
    case .leftMouseUp, .rightMouseUp, .otherMouseUp: heldButtons = max(0, heldButtons - 1)
    default: break
    }
    lastActivity = ProcessInfo.processInfo.systemUptime
    activityGeneration &+= 1
  }

  var activityState: (epoch: UInt64, quiet: Bool, monitored: Bool) {
    let monitored = eventTap.map { CGEvent.tapIsEnabled(tap: $0) } ?? false
    let mods = CGEventSource.flagsState(.hidSystemState).intersection([.maskCommand,.maskControl,.maskShift,.maskAlternate])
    lock.lock(); defer { lock.unlock() }
    return (activityGeneration, monitored && !_aborted && heldKeys == 0 && heldButtons == 0 &&
            mods.isEmpty && ProcessInfo.processInfo.systemUptime - lastActivity >= 3, monitored)
  }

  func setBusy(_ busy: Bool) {
    lock.lock()
    _busy = busy
    lock.unlock()
  }

  var aborted: Bool {
    lock.lock(); defer { lock.unlock() }
    return _aborted
  }

  func resetAbort() {
    lock.lock()
    _aborted = false
    _quietUntil = 0
    _quietGen &+= 1
    lock.unlock()
  }

  func triggerAbort() {
    lock.lock()
    _aborted = true
    _quietGen &+= 1
    lock.unlock()
    if backgroundMode {
      DispatchQueue.main.async { BackgroundCursor.shared.hide() }
    } else {
      releaseMouseIfNeeded()
    }
    HUD.shared.show(
      "🛑 Screendive 已紧急停止 (Double-Esc)",
      bg: NSColor(calibratedRed: 0.75, green: 0.12, blue: 0.15, alpha: 0.92),
      saveActive: false, transient: true
    )
  }

  private func releaseMouseIfNeeded() {
    let src = CGEventSource(stateID: .hidSystemState)
    let pt = CGEvent(source: nil)?.location ?? .zero
    if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
      up.setIntegerValueField(.eventSourceUserData, value: MAGIC_TAG)
      up.post(tap: .cghidEventTap)
    }
  }

  func noteHumanMouse(_ pt: CGPoint) {
    lock.lock()
    if _aborted {
      lock.unlock()
      return
    }
    if let prev = lastHumanPt {
      let dist = hypot(pt.x - prev.x, pt.y - prev.y)
      if dist > 18 {
        lastHumanPt = pt
        if !_busy {
          lock.unlock()
          return
        }
        _quietUntil = CFAbsoluteTimeGetCurrent() + 1.8
        _quietGen &+= 1
        let gen = _quietGen
        lock.unlock()
        HUD.shared.show(
          "⏸ 检测到移动鼠标，自动暂停让权...",
          bg: NSColor(calibratedRed: 0.72, green: 0.48, blue: 0.06, alpha: 0.92),
          saveActive: false
        )
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.85) {
          self.lock.lock()
          let stillSame = (self._quietGen == gen && !self._aborted && CFAbsoluteTimeGetCurrent() >= self._quietUntil)
          self.lock.unlock()
          if stillSame {
            HUD.shared.restoreActiveStyle()
          }
        }
        return
      }
    } else {
      lastHumanPt = pt
    }
    lock.unlock()
  }

  func resetHumanAnchor(_ pt: CGPoint) {
    lock.lock()
    lastHumanPt = pt
    lock.unlock()
  }

  func handleEscPress() {
    let now = CFAbsoluteTimeGetCurrent()
    lock.lock()
    let dt = now - lastEscTime
    lastEscTime = now
    lock.unlock()
    if dt < 0.48 {
      triggerAbort()
    }
  }

  func waitReady() -> Bool {
    var waitedQuiet = false
    while true {
      lock.lock()
      let ab = _aborted
      let rem = _quietUntil - CFAbsoluteTimeGetCurrent()
      lock.unlock()
      if ab { return false }
      if rem <= 0 {
        if waitedQuiet { HUD.shared.restoreActiveStyle() }
        return true
      }
      waitedQuiet = true
      Thread.sleep(forTimeInterval: min(0.06, rem))
    }
  }

  func startEventTap() {
    var mask: CGEventMask =
      (1 << CGEventType.keyDown.rawValue)
      | (1 << CGEventType.mouseMoved.rawValue)
      | (1 << CGEventType.leftMouseDragged.rawValue)

    if cooperative {
      for kind: CGEventType in [.keyUp,.flagsChanged,.scrollWheel,.rightMouseDragged,.otherMouseDragged,
                                .leftMouseDown,.leftMouseUp,.rightMouseDown,.rightMouseUp,.otherMouseDown,.otherMouseUp] {
        mask |= 1 << kind.rawValue
      }
    }
    let cb: CGEventTapCallBack = { _, type, event, _ in
      if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let tap = SafetyController.shared.eventTap {
          CGEvent.tapEnable(tap: tap, enable: true)
        }
        return Unmanaged.passUnretained(event)
      }
      if event.getIntegerValueField(.eventSourceUserData) == MAGIC_TAG {
        return Unmanaged.passUnretained(event)
      }
      if cooperative {
        SafetyController.shared.activity(type, repeating: type == .keyDown && event.getIntegerValueField(.keyboardEventAutorepeat) != 0)
      }
      if type == .keyDown {
        if event.getIntegerValueField(.keyboardEventKeycode) == 53
          && event.getIntegerValueField(.keyboardEventAutorepeat) == 0 {
          SafetyController.shared.handleEscPress()
        }
      } else if !backgroundMode && (type == .mouseMoved || type == .leftMouseDragged) {
        SafetyController.shared.noteHumanMouse(event.location)
      }
      return Unmanaged.passUnretained(event)
    }

    if let tap = CGEvent.tapCreate(
      tap: .cgSessionEventTap,
      place: .headInsertEventTap,
      options: .listenOnly,
      eventsOfInterest: mask,
      callback: cb,
      userInfo: nil
    ) {
      self.eventTap = tap
      let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
      CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
      CGEvent.tapEnable(tap: tap, enable: true)
    }
  }
}

// Display only. This panel never participates in hit testing or target-window capture.
final class BackgroundCursor: NSView {
  static let shared = BackgroundCursor(frame: NSRect(x: 0, y: 0, width: 76, height: 76))
  override var isFlipped: Bool { true }
  private let tip = CGPoint(x: 25, y: 25)
  private let ink = NSColor(srgbRed: 0.02, green: 0.53, blue: 0.48, alpha: 1)
  private var lastWindow: CGWindowID?
  private var lastPoint: CGPoint?
  private var pulseStart: TimeInterval = 0
  private var lastUpdate: TimeInterval = 0
  private var lastLivenessCheck: TimeInterval = 0
  private var timer: Timer?
  private var symbol = "sparkles"

  private lazy var overlay: NSPanel = {
    let panel = NSPanel(contentRect: bounds, styleMask: [.borderless, .nonactivatingPanel],
                        backing: .buffered, defer: false)
    panel.animationBehavior = .none
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.ignoresMouseEvents = true
    panel.hidesOnDeactivate = false
    panel.level = .statusBar
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.contentView = self
    return panel
  }()

  func show(_ target: BackgroundWindow, at point: CGPoint?, symbol: String, pulse: Bool = false) {
    showWindow(id: target.id, frame: target.frame, at: point, symbol: symbol, pulse: pulse)
  }

  func showWindow(id: CGWindowID, frame: CGRect, at point: CGPoint?, symbol: String, pulse: Bool = false) {
    guard !SafetyController.shared.aborted, let primary = NSScreen.screens.first else { return }
    if lastWindow != id { lastPoint = nil }
    lastWindow = id
    if let point { lastPoint = point }
    // Keyboard/observe events carry the user's physical pointer location. Never follow it.
    let fallback = persistentCursor
      ? CGPoint(x: max(frame.minX + 48, frame.maxX - 96), y: min(frame.maxY - 48, frame.minY + 96))
      : CGPoint(x: frame.midX, y: frame.minY + 16)
    let pos = lastPoint ?? fallback
    lastUpdate = ProcessInfo.processInfo.systemUptime
    lastLivenessCheck = lastUpdate
    if pulse { pulseStart = lastUpdate } else if point != nil { pulseStart = 0 }
    self.symbol = symbol
    overlay.setFrameOrigin(NSPoint(x: pos.x - tip.x, y: primary.frame.maxY - pos.y - bounds.height + tip.y))
    overlay.alphaValue = 1
    if !overlay.isVisible { overlay.orderFrontRegardless() }
    needsDisplay = true
    if timer == nil {
      timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 30, repeats: true) { _ in
        let now = ProcessInfo.processInfo.systemUptime
        if SafetyController.shared.aborted { self.hide(); return }
        if persistentCursor {
          if self.pulseStart > 0 {
            self.needsDisplay = true
            if now - self.pulseStart >= 0.4 { self.pulseStart = 0 }
          } else if now - self.lastLivenessCheck >= 1.0 {
            self.lastLivenessCheck = now
            if let winId = self.lastWindow {
              let infos = CGWindowListCopyWindowInfo(.optionIncludingWindow, winId) as? [[String: Any]]
              if infos?.first?[kCGWindowIsOnscreen as String] as? Bool != true {
                self.hide(); return
              }
            }
          }
          return
        }
        let elapsed = now - self.lastUpdate
        if elapsed >= 1.25 { self.hide(); return }
        if elapsed > 1 { self.overlay.alphaValue = (1.25 - elapsed) * 4 }
        if self.pulseStart > 0 {
          self.needsDisplay = true
          if now - self.pulseStart >= 0.4 { self.pulseStart = 0 }
        }
      }
    }
  }

  func hide() {
    guard let timer else { return }
    timer.invalidate()
    self.timer = nil
    overlay.orderOut(nil)
    lastWindow = nil
    lastPoint = nil
    pulseStart = 0
  }

  override func draw(_ dirtyRect: NSRect) {
    NSColor.clear.setFill()
    bounds.fill(using: .copy)
    let progress = (ProcessInfo.processInfo.systemUptime - pulseStart) / 0.4
    if progress < 1 {
      let radius = 5 + 17 * progress
      let ring = NSBezierPath(ovalIn: NSRect(x: tip.x - radius, y: tip.y - radius,
                                           width: radius * 2, height: radius * 2))
      ink.withAlphaComponent(0.18 * (1 - progress)).setFill()
      ring.fill()
      ink.withAlphaComponent(1 - progress).setStroke()
      ring.lineWidth = 2.5
      ring.stroke()
    }

    let arrow = NSBezierPath()
    arrow.move(to: tip)
    for (x, y) in [(3, 23), (9, 17), (14, 26), (19, 23), (14, 14), (22, 13)] {
      arrow.line(to: CGPoint(x: tip.x + CGFloat(x), y: tip.y + CGFloat(y)))
    }
    arrow.close()
    arrow.lineJoinStyle = .round
    let badge = NSBezierPath(ovalIn: NSRect(x: 44, y: 42, width: 21, height: 21))
    // Blur behind the silhouette so the white edge and pointer tip stay sharp.
    NSGraphicsContext.saveGraphicsState()
    let glow = NSShadow()
    glow.shadowColor = NSColor(srgbRed: 0, green: 0.86, blue: 0.77, alpha: 0.9)
    glow.shadowOffset = .zero
    glow.shadowBlurRadius = 7
    glow.set()
    ink.setFill()
    for shape in [arrow, badge] {
      shape.lineWidth = 5
      ink.withAlphaComponent(0.55).setStroke()
      shape.fill()
      shape.stroke()
    }
    NSGraphicsContext.restoreGraphicsState()

    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow()
    shadow.shadowColor = NSColor.black.withAlphaComponent(0.26)
    shadow.shadowOffset = NSSize(width: 0, height: -1)
    shadow.shadowBlurRadius = 3
    shadow.set()
    NSColor.white.setStroke()
    for shape in [arrow, badge] {
      shape.lineWidth = 3.5
      shape.stroke()
    }
    NSGraphicsContext.restoreGraphicsState()
    ink.setFill()
    let highlight = NSColor(srgbRed: 0.02, green: 0.76, blue: 0.66, alpha: 1)
    let deepTeal = NSColor(srgbRed: 0, green: 0.39, blue: 0.41, alpha: 1)
    NSGradient(starting: highlight, ending: deepTeal)?.draw(in: arrow, angle: 60)
    badge.fill()
    let config = NSImage.SymbolConfiguration(pointSize: 11, weight: .bold)
      .applying(.init(paletteColors: [.white]))
    if let image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?.withSymbolConfiguration(config) {
      let scale = min(15 / image.size.width, 14 / image.size.height)
      let w = image.size.width * scale, h = image.size.height * scale
      image.draw(in: NSRect(x: 54.5 - w / 2, y: 52.5 - h / 2, width: w, height: h),
                 from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
    }
  }
}

final class HUD {
  static let shared = HUD()
  private var panel: NSPanel?
  private var label: NSTextField?
  private var lastActiveText: String?
  private var dismissal: DispatchWorkItem?
  private let defaultBg = NSColor(calibratedRed: 0.08, green: 0.11, blue: 0.16, alpha: 0.88)

  private func ensurePanel() {
    if panel != nil { return }
    let width: CGFloat = 560
    let height: CGFloat = 36
    let screen = NSScreen.screens.first ?? NSScreen.main!
    let x = screen.frame.midX - width / 2
    let y = screen.visibleFrame.maxY - height - 10

    let p = NSPanel(
      contentRect: NSRect(x: x, y: y, width: width, height: height),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    p.animationBehavior = .none
    p.level = .statusBar
    p.isOpaque = false
    p.backgroundColor = .clear
    p.hasShadow = true
    p.ignoresMouseEvents = true
    p.hidesOnDeactivate = false
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]

    let box = NSView(frame: NSRect(x: 0, y: 0, width: width, height: height))
    box.wantsLayer = true
    box.layer?.cornerRadius = 18
    box.layer?.backgroundColor = defaultBg.cgColor
    box.layer?.borderWidth = 1
    box.layer?.borderColor = NSColor(calibratedWhite: 1.0, alpha: 0.18).cgColor

    let tf = NSTextField(labelWithString: "")
    tf.frame = NSRect(x: 16, y: 7, width: width - 32, height: 22)
    tf.font = NSFont.monospacedSystemFont(ofSize: 12.5, weight: .medium)
    tf.textColor = .white
    tf.alignment = .center
    tf.lineBreakMode = .byTruncatingTail

    box.addSubview(tf)
    p.contentView = box
    self.panel = p
    self.label = tf
  }

  func show(_ text: String, bg: NSColor? = nil, saveActive: Bool = true, transient: Bool = false) {
    guard !backgroundMode else { return }
    DispatchQueue.main.async {
      self.dismissal?.cancel()
      if transient { self.lastActiveText = nil }
      else if saveActive { self.lastActiveText = text }
      self.ensurePanel()
      self.label?.stringValue = text
      self.panel?.contentView?.layer?.backgroundColor = (bg ?? self.defaultBg).cgColor
      self.panel?.orderFrontRegardless()
      // Even if the caller abandons a task without stop, never pin a stale label indefinitely.
      let dismiss = DispatchWorkItem { self.hideOnMain() }
      self.dismissal = dismiss
      DispatchQueue.main.asyncAfter(deadline: .now() + (transient ? 1.5 : 15), execute: dismiss)
    }
  }

  private func hideOnMain() {
    dismissal?.cancel()
    dismissal = nil
    lastActiveText = nil
    panel?.orderOut(nil)
  }

  func hide() {
    DispatchQueue.main.async { self.hideOnMain() }
  }

  func moveToDisplayHostingQuartz(x qx: CGFloat, width qw: CGFloat, y qy: CGFloat) {
    DispatchQueue.main.async {
      self.ensurePanel()
      guard let p = self.panel else { return }
      let primaryH = NSScreen.screens.first?.frame.height ?? 1080
      let appkitPt = NSPoint(x: qx + qw / 2, y: primaryH - max(qy, 40))
      if let targetScreen = NSScreen.screens.first(where: { $0.frame.contains(appkitPt) }) ?? NSScreen.main {
        let nx = targetScreen.frame.midX - p.frame.width / 2
        let ny = targetScreen.visibleFrame.maxY - p.frame.height - 8
        p.setFrameOrigin(NSPoint(x: nx, y: ny))
      }
    }
  }

  func restoreActiveStyle() {
    DispatchQueue.main.async {
      guard let text = self.lastActiveText else { return }
      self.label?.stringValue = text
      self.panel?.contentView?.layer?.backgroundColor = self.defaultBg.cgColor
    }
  }
}

// MARK: - 64x64 Grayscale Frame-Diff Tracker (< 0.5ms per capture)

final class FrameDiffTracker {
  static let shared = FrameDiffTracker()
  private var previousByBundle: [String: [UInt8]] = [:]
  private let lock = NSLock()

  func computeAndStore(bundleId: String, image: CGImage) -> Double {
    let side = 64
    var pixels = [UInt8](repeating: 0, count: side * side)
    let colorSpace = CGColorSpaceCreateDeviceGray()
    if let ctx = CGContext(
      data: &pixels,
      width: side,
      height: side,
      bitsPerComponent: 8,
      bytesPerRow: side,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.none.rawValue
    ) {
      ctx.interpolationQuality = .low
      ctx.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
    }

    lock.lock()
    defer { lock.unlock() }
    guard let prev = previousByBundle[bundleId], prev.count == pixels.count else {
      previousByBundle[bundleId] = pixels
      return -1.0
    }
    var totalDiff = 0
    for i in 0..<pixels.count {
      totalDiff += abs(Int(pixels[i]) - Int(prev[i]))
    }
    previousByBundle[bundleId] = pixels
    return Double(totalDiff) / Double(pixels.count)
  }
}

// MARK: - Input Primitives

func parseModifierFlags(_ mods: [String]) -> CGEventFlags {
  var flags: CGEventFlags = []
  for m in mods {
    switch m.lowercased() {
    case "cmd", "command", "meta": flags.insert(.maskCommand)
    case "shift": flags.insert(.maskShift)
    case "alt", "opt", "option": flags.insert(.maskAlternate)
    case "ctrl", "control": flags.insert(.maskControl)
    default: break
    }
  }
  return flags
}

// Resolve each input against the captured PID, window and bounds. Never retarget stale coordinates.
struct BackgroundWindow {
  let pid: pid_t
  let id: CGWindowID
  let frame: CGRect

  init?(_ req: [String: Any]) {
    guard let pid = req["pid"] as? Int32, pid > 0,
          let bid = req["bundleId"] as? String, !bid.isEmpty,
          let app = findTargetApp(bid, pid: pid), cooperative || !app.isActive,
          let id = req["windowId"] as? UInt32,
          let windows = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]],
          let window = windows.first, window[kCGWindowOwnerPID as String] as? Int32 == pid,
          window[kCGWindowIsOnscreen as String] as? Bool == true,
          let bounds = window[kCGWindowBounds as String] as? [String: Any],
          let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary),
          let region = req["region"] as? [Double],
          region == [frame.minX, frame.minY, frame.width, frame.height] else { return nil }
    self.pid = pid
    self.id = id
    self.frame = frame
  }
}

// AppKit needs both the NSEvent window number (field 51) and a window-local point.
// This CoreGraphics symbol is undocumented. Refuse background input if it is absent.
typealias SetWindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
let setWindowLocation = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation").map {
  unsafeBitCast($0, to: SetWindowLocation.self)
}

func postTagged(_ event: CGEvent, pid: pid_t? = nil, window: BackgroundWindow? = nil) {
  event.setIntegerValueField(.eventSourceUserData, value: MAGIC_TAG)
  if let window {
    event.setIntegerValueField(CGEventField(rawValue: 51)!, value: Int64(window.id))
    if event.type != .keyDown && event.type != .keyUp {
      setWindowLocation?(event, CGPoint(x: event.location.x - window.frame.minX, y: event.location.y - window.frame.minY))
      event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window.id))
      event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window.id))
    }
    event.postToPid(window.pid)
    let point = event.location
    switch event.type {
    case .leftMouseDown, .rightMouseDown:
      DispatchQueue.main.async { BackgroundCursor.shared.show(window, at: point, symbol: "sparkles", pulse: true) }
    case .leftMouseDragged:
      DispatchQueue.main.async { BackgroundCursor.shared.show(window, at: point, symbol: "arrow.up.and.down.and.arrow.left.and.right") }
    case .scrollWheel:
      let dy = event.getIntegerValueField(.scrollWheelEventDeltaAxis1)
      let dx = event.getIntegerValueField(.scrollWheelEventDeltaAxis2)
      let symbol = dy != 0 ? (dy > 0 ? "chevron.up.2" : "chevron.down.2") : (dx > 0 ? "chevron.left.2" : "chevron.right.2")
      DispatchQueue.main.async { BackgroundCursor.shared.show(window, at: point, symbol: symbol) }
    default: break
    }
  } else if let pid {
    event.postToPid(pid)
  } else if !backgroundMode {
    event.post(tap: .cghidEventTap)
  }
}

func typeBackground(_ text: String, window: BackgroundWindow) -> Bool {
  let src = CGEventSource(stateID: .privateState)
  for ch in text {
    guard !SafetyController.shared.aborted,
          let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
          let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) else { return false }
    let units = Array(String(ch).utf16)
    for event in [down, up] {
      event.flags = []
      event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      postTagged(event, window: window)
    }
  }
  return true
}

func currentMouseQuartz() -> CGPoint {
  CGEvent(source: nil)?.location ?? .zero
}

func adaptiveMoveDuration(from start: CGPoint, to dst: CGPoint, capMs: Int) -> Int {
  let dist = hypot(dst.x - start.x, dst.y - start.y)
  if dist < 2 { return 0 }
  return max(32, min(capMs, Int((dist * 0.28).rounded())))
}

func smoothMove(to dst: CGPoint, durationMs: Int = 180) -> Bool {
  guard SafetyController.shared.waitReady() else { return false }
  let start = currentMouseQuartz()
  let dist = hypot(dst.x - start.x, dst.y - start.y)
  if dist < 2 {
    SafetyController.shared.resetHumanAnchor(dst)
    return true
  }
  let steps = max(4, min(40, durationMs / 8))
  let stepSleep = Double(durationMs) / 1000.0 / Double(steps)
  let src = CGEventSource(stateID: .hidSystemState)

  for i in 1...steps {
    if !SafetyController.shared.waitReady() { return false }
    let t = Double(i) / Double(steps)
    let ease = 0.5 - 0.5 * cos(Double.pi * t)
    let pt = CGPoint(x: start.x + (dst.x - start.x) * ease, y: start.y + (dst.y - start.y) * ease)
    if let ev = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
      postTagged(ev)
      SafetyController.shared.resetHumanAnchor(pt)
    }
    Thread.sleep(forTimeInterval: stepSleep)
  }
  return true
}

private var globalMouseEventSeq: Int64 = 100
private var lastLeftUpTime: CFAbsoluteTime = 0
private var lastLeftUpPt: CGPoint = .zero
private let mouseSeqLock = NSLock()

func nextMouseEventNumber() -> Int64 {
  mouseSeqLock.lock()
  defer { mouseSeqLock.unlock() }
  globalMouseEventSeq += 1
  return globalMouseEventSeq
}

func recordLeftUp(at pt: CGPoint) {
  mouseSeqLock.lock()
  lastLeftUpTime = CFAbsoluteTimeGetCurrent()
  lastLeftUpPt = pt
  mouseSeqLock.unlock()
}

func waitAvoidAccidentalDoubleClick(at pt: CGPoint) {
  mouseSeqLock.lock()
  let dt = CFAbsoluteTimeGetCurrent() - lastLeftUpTime
  let dist = hypot(pt.x - lastLeftUpPt.x, pt.y - lastLeftUpPt.y)
  mouseSeqLock.unlock()
  if dist < 8.0 && dt >= 0 && dt < 0.38 {
    Thread.sleep(forTimeInterval: 0.38 - dt)
  }
}

func performClick(at pt: CGPoint, right: Bool = false, count: Int = 1, mods: [String] = [], window: BackgroundWindow?) -> Bool {
  let moveMs = window == nil ? adaptiveMoveDuration(from: currentMouseQuartz(), to: pt, capMs: 105) : 0
  guard window != nil || moveMs == 0 || smoothMove(to: pt, durationMs: moveMs) else { return false }
  let src = CGEventSource(stateID: window == nil ? .hidSystemState : .privateState)
  let btn: CGMouseButton = right ? .right : .left
  let downType: CGEventType = right ? .rightMouseDown : .leftMouseDown
  let upType: CGEventType = right ? .rightMouseUp : .leftMouseUp
  let flags = parseModifierFlags(mods)

  for c in 1...max(1, count) {
    if !SafetyController.shared.waitReady() { return false }
    let evNum = nextMouseEventNumber()
    if let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: pt, mouseButton: btn),
       let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: btn) {
      down.flags = flags
      up.flags = flags
      down.setIntegerValueField(.mouseEventClickState, value: Int64(c))
      up.setIntegerValueField(.mouseEventClickState, value: Int64(c))
      down.setIntegerValueField(.mouseEventNumber, value: evNum)
      up.setIntegerValueField(.mouseEventNumber, value: evNum)
      postTagged(down, window: window)
      Thread.sleep(forTimeInterval: 0.03)
      postTagged(up, window: window)
      if !right { recordLeftUp(at: pt) }
    }
    if c < count { Thread.sleep(forTimeInterval: 0.05) }
  }
  SafetyController.shared.resetHumanAnchor(pt)
  return true
}

func performDrag(points: [CGPoint], durationMs: Int = 420, window: BackgroundWindow?) -> Bool {
  guard points.count >= 2 else { return false }
  let clampedMs = max(240, min(650, durationMs))
  let startPt = points[0]
  guard window != nil || smoothMove(to: startPt, durationMs: 110) else { return false }
  // Avoid macOS coalescing a preceding click + immediate drag at the same spot into a double-click
  // (which opens text-edit mode instead of dragging on canvas/design tools).
  waitAvoidAccidentalDoubleClick(at: startPt)
  // Brief hover dwell at start so QtQuick/Canvas overlays activate their hover/selection hitbox
  Thread.sleep(forTimeInterval: 0.045)
  let src = CGEventSource(stateID: window == nil ? .hidSystemState : .privateState)
  let evNum = nextMouseEventNumber()
  guard let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: startPt, mouseButton: .left) else {
    return false
  }
  down.setIntegerValueField(.mouseEventClickState, value: 1)
  down.setIntegerValueField(.mouseEventNumber, value: evNum)
  postTagged(down, window: window)
  Thread.sleep(forTimeInterval: 0.075)

  let segments = points.count - 1
  let segDuration = max(90, clampedMs / segments)
  var lastPt = startPt
  var accDx = 0.0
  var accDy = 0.0
  for seg in 0..<segments {
    let p1 = points[seg]
    let p2 = points[seg + 1]
    let steps = max(14, segDuration / 12)
    let stepSleep = Double(segDuration) / 1000.0 / Double(steps)
    for i in 1...steps {
      if SafetyController.shared.aborted {
        if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: window == nil ? currentMouseQuartz() : lastPt, mouseButton: .left) {
          up.setIntegerValueField(.mouseEventClickState, value: 1)
          up.setIntegerValueField(.mouseEventNumber, value: evNum)
          postTagged(up, window: window)
        }
        return false
      }
      let t = Double(i) / Double(steps)
      let ease = segments == 1 ? (0.5 - 0.5 * cos(Double.pi * t)) : t
      let pt = CGPoint(x: p1.x + (p2.x - p1.x) * ease, y: p1.y + (p2.y - p1.y) * ease)
      accDx += Double(pt.x - lastPt.x)
      accDy += Double(pt.y - lastPt.y)
      let intDx = Int64(accDx.rounded())
      let intDy = Int64(accDy.rounded())
      accDx -= Double(intDx)
      accDy -= Double(intDy)
      if let drag = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: pt, mouseButton: .left) {
        drag.setIntegerValueField(.mouseEventClickState, value: 1)
        drag.setIntegerValueField(.mouseEventNumber, value: evNum)
        drag.setIntegerValueField(.mouseEventDeltaX, value: intDx)
        drag.setIntegerValueField(.mouseEventDeltaY, value: intDy)
        postTagged(drag, window: window)
        SafetyController.shared.resetHumanAnchor(pt)
      }
      lastPt = pt
      Thread.sleep(forTimeInterval: stepSleep)
    }
  }

  let endPt = points.last!
  Thread.sleep(forTimeInterval: 0.075)
  if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: endPt, mouseButton: .left) {
    up.setIntegerValueField(.mouseEventClickState, value: 1)
    up.setIntegerValueField(.mouseEventNumber, value: evNum)
    postTagged(up, window: window)
    recordLeftUp(at: endPt)
  }
  SafetyController.shared.resetHumanAnchor(endPt)
  return true
}

func performScroll(at pt: CGPoint?, dx: Int32, dy: Int32, window: BackgroundWindow?) -> Bool {
  if window == nil, let targetPt = pt {
    let moveMs = adaptiveMoveDuration(from: currentMouseQuartz(), to: targetPt, capMs: 85)
    guard moveMs == 0 || smoothMove(to: targetPt, durationMs: moveMs) else { return false }
  } else {
    guard SafetyController.shared.waitReady() else { return false }
  }
  let src = CGEventSource(stateID: window == nil ? .hidSystemState : .privateState)
  // Continuous pixel-accurate trackpad scroll (`units: .pixel` sets `NSEvent.hasPreciseScrollingDeltas = true`,
  // `scrollingDeltaY = exact logical points`, and `deltaY = points / 10` for legacy line-scroll views):
  // - Small shorthand magnitudes (<= 30) are treated as wheel lines (~24pt per line).
  // - Larger magnitudes (> 30) are delivered 1:1 as logical point deltas (capped at 3600pt per action),
  //   eliminating the 10x damping of `units: .line` where `scrollingDeltaY` equals raw line count.
  let toPixels: (Int) -> Int = { val in
    if val == 0 { return 0 }
    let mag: Int
    if abs(val) <= 30 {
      mag = abs(val) * 24
    } else {
      mag = min(3600, abs(val))
    }
    return val > 0 ? mag : -mag
  }
  let totalPxX = toPixels(Int(dx))
  let totalPxY = toPixels(Int(dy))
  let maxPx = max(abs(totalPxX), abs(totalPxY))
  if maxPx == 0 { return true }
  let pulses = max(2, min(18, Int(ceil(Double(maxPx) / 80.0))))
  let targetLoc = pt ?? (window.map { CGPoint(x: $0.frame.midX, y: $0.frame.midY) })

  // Emit authentic macOS trackpad phase lifecycle (.began -> .changed... -> .ended)
  // so QtQuick (QNSView), Chromium, WebKit, and AppKit honor exact 1:1 pixel scrollingDeltaY
  // instead of falling back to 10x-damped discrete wheel line deltas when phase == .none.
  if let beginEv = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: 0, wheel2: 0, wheel3: 0) {
    beginEv.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
    beginEv.setIntegerValueField(.scrollWheelEventScrollPhase, value: Int64(CGScrollPhase.began.rawValue))
    if window != nil, let loc = targetLoc { beginEv.location = loc }
    postTagged(beginEv, window: window)
  }

  var remX = totalPxX
  var remY = totalPxY
  for i in 0..<pulses {
    if !SafetyController.shared.waitReady() { return false }
    let left = pulses - i
    let stepX = left == 1 ? remX : Int((Double(remX) / Double(left)).rounded())
    let stepY = left == 1 ? remY : Int((Double(remY) / Double(left)).rounded())
    remX -= stepX
    remY -= stepY
    guard let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: Int32(stepY), wheel2: Int32(stepX), wheel3: 0) else {
      return false
    }
    ev.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
    ev.setIntegerValueField(.scrollWheelEventScrollPhase, value: Int64(CGScrollPhase.changed.rawValue))
    if window != nil, let loc = targetLoc { ev.location = loc }
    postTagged(ev, window: window)
    if i < pulses - 1 {
      Thread.sleep(forTimeInterval: 0.008)
    }
  }

  if let endEv = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: 0, wheel2: 0, wheel3: 0) {
    endEv.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
    endEv.setIntegerValueField(.scrollWheelEventScrollPhase, value: Int64(CGScrollPhase.ended.rawValue))
    if window != nil, let loc = targetLoc { endEv.location = loc }
    postTagged(endEv, window: window)
  }
  return true
}

let KEY_CODES: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
  "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
  "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
  "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36,
  "enter": 36, "l": 37, "j": 38, "k": 40, ";": 41, ",": 43, "/": 44, "n": 45, "m": 46,
  ".": 47, "tab": 48, "space": 49, "backspace": 51, "delete": 51, "escape": 53,
  "esc": 53, "home": 115, "pageup": 116, "forwarddelete": 117, "end": 119, "pagedown": 121,
  "left": 123, "right": 124, "down": 125, "up": 126,
]

func performKey(_ keyName: String, mods: [String], pid: pid_t? = nil, window: BackgroundWindow? = nil) -> Bool {
  guard SafetyController.shared.waitReady() else { return false }
  guard let kc = KEY_CODES[keyName.lowercased()] else { return false }
  let flags = parseModifierFlags(mods)
  let src = CGEventSource(stateID: .hidSystemState)
  if let down = CGEvent(keyboardEventSource: src, virtualKey: kc, keyDown: true),
     let up = CGEvent(keyboardEventSource: src, virtualKey: kc, keyDown: false) {
    down.flags = flags
    up.flags = flags
    postTagged(down, pid: pid, window: window)
    Thread.sleep(forTimeInterval: 0.03)
    postTagged(up, pid: pid, window: window)
    return true
  }
  return false
}

let SHIFT_KEY_CODES: [Character: CGKeyCode] = [
  "!": 18, "@": 19, "#": 20, "$": 21, "%": 23, "^": 22, "&": 26, "*": 28,
  "(": 25, ")": 29, "_": 27, "+": 24, "{": 33, "}": 30, "|": 42, ":": 41,
  "\"": 39, "<": 43, ">": 47, "?": 44, "~": 50,
]

let EXTRA_ASCII_KEY_CODES: [Character: CGKeyCode] = [
  " ": 49, "'": 39, "\\": 42, "`": 50, "\n": 36, "\t": 48,
]

func typeAsciiChar(_ ch: Character, src: CGEventSource?) -> Bool {
  var kc: CGKeyCode?
  var flags: CGEventFlags = []
  if let shifted = SHIFT_KEY_CODES[ch] {
    kc = shifted
    flags = .maskShift
  } else if let extra = EXTRA_ASCII_KEY_CODES[ch] {
    kc = extra
  } else if ch.isUppercase, let lower = ch.lowercased().first, let code = KEY_CODES[String(lower)] {
    kc = code
    flags = .maskShift
  } else if let code = KEY_CODES[String(ch)] {
    kc = code
  }

  if let virtualKey = kc {
    guard let down = CGEvent(keyboardEventSource: src, virtualKey: virtualKey, keyDown: true),
          let up = CGEvent(keyboardEventSource: src, virtualKey: virtualKey, keyDown: false) else {
      return false
    }
    down.flags = flags
    up.flags = flags
    postTagged(down)
    Thread.sleep(forTimeInterval: 0.012)
    postTagged(up)
    Thread.sleep(forTimeInterval: 0.01)
    return true
  }

  var utf16 = Array(String(ch).utf16)
  guard let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
        let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) else {
    return false
  }
  down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
  up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
  postTagged(down)
  Thread.sleep(forTimeInterval: 0.012)
  postTagged(up)
  Thread.sleep(forTimeInterval: 0.01)
  return true
}

/// Check whether the current macOS keyboard input source is ASCII-capable (e.g. ABC/U.S.).
/// CJK IMEs (Pinyin, WeType, etc.) report `false` and intercept raw CGEvent keycodes
/// (turning `.` into `。` or capturing ASCII letters into candidate popups).
func isCurrentInputSourceAsciiCapable() -> Bool {
  var isAscii = true
  let check = {
    if let src = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
       let ptr = TISGetInputSourceProperty(src, kTISPropertyInputSourceIsASCIICapable) {
      isAscii = CFBooleanGetValue(Unmanaged<CFBoolean>.fromOpaque(ptr).takeUnretainedValue())
    }
  }
  if Thread.isMainThread {
    check()
  } else {
    DispatchQueue.main.sync { check() }
  }
  return isAscii
}

/// Native UTF-8 text entry:
/// - Pure ASCII text under an ASCII-capable keyboard uses real virtual-key CGEvents so numeric
///   spinboxes, QtQuick fields, and system dialogs that ignore Cmd+V accept values reliably.
/// - Non-ASCII text OR any text when a non-ASCII IME (e.g. Chinese Pinyin / WeType) is active
///   uses clipboard paste (Cmd+V, preserving prior clipboard string) so the IME never converts
///   `.` -> `。` or hijacks ASCII keystrokes into a composition window.
func performTypeText(_ text: String) -> Bool {
  guard SafetyController.shared.waitReady() else { return false }
  if text.isEmpty { return true }

  let hasNonAscii = text.unicodeScalars.contains { !$0.isASCII }
  if hasNonAscii || !isCurrentInputSourceAsciiCapable() {
    var prevString: String?
    var writtenCount: Int = -1
    DispatchQueue.main.sync {
      let pb = NSPasteboard.general
      prevString = pb.string(forType: .string)
      pb.clearContents()
      pb.setString(text, forType: .string)
      writtenCount = pb.changeCount
    }
    Thread.sleep(forTimeInterval: 0.035)
    let ok = performKey("v", mods: ["cmd"])
    Thread.sleep(forTimeInterval: 0.14)
    if writtenCount >= 0 {
      let savedPrev = prevString
      let expectedCount = writtenCount
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) {
        let pb = NSPasteboard.general
        if pb.changeCount == expectedCount {
          pb.clearContents()
          if let prev = savedPrev {
            pb.setString(prev, forType: .string)
          }
        }
      }
    }
    return ok
  }

  let src = CGEventSource(stateID: .hidSystemState)
  for ch in text {
    if !SafetyController.shared.waitReady() { return false }
    if !typeAsciiChar(ch, src: src) { return false }
  }
  return true
}

// MARK: - App Discovery & Window Capture

/// Always prefer `.regular` activationPolicy to avoid binding to background TrayHelper processes sharing the same bundleId.
/// When `pid` is specified, bind strictly to that exact process (verifying `bundleId` if non-empty) and never fall back to sibling instances.
func findTargetApp(_ bundleId: String, pid: pid_t? = nil) -> NSRunningApplication? {
  if let targetPid = pid, targetPid > 0 {
    guard let app = NSRunningApplication(processIdentifier: targetPid),
          !app.isTerminated else {
      return nil
    }
    if !bundleId.isEmpty, app.bundleIdentifier != bundleId {
      return nil
    }
    return app
  }
  let matches = NSWorkspace.shared.runningApplications.filter { $0.bundleIdentifier == bundleId }
  return matches.first(where: { $0.activationPolicy == .regular }) ?? matches.first
}

func listRegularApps() -> [[String: Any]] {
  let state = SafetyController.shared.activityState
  return NSWorkspace.shared.runningApplications
    .filter { $0.activationPolicy == .regular && $0.bundleIdentifier != nil }
    .map {
      [
        "bundleId": $0.bundleIdentifier ?? "",
        "name": $0.localizedName ?? "",
        "pid": $0.processIdentifier,
        "isActive": $0.isActive,
        "cooperative": cooperative,
        "inputMonitored": cooperative && state.monitored,
        "inputQuiet": cooperative && state.quiet,
        "inputEpoch": cooperative ? state.epoch : 0,
        "inputAborted": cooperative && SafetyController.shared.aborted,
      ]
    }
}

final class MenuShortcutCache {
  static let shared = MenuShortcutCache()
  private let lock = NSLock()
  private var byPid: [pid_t: (ts: CFAbsoluteTime, items: [String])] = [:]
  private let ttl: CFAbsoluteTime = 30.0

  func get(_ pid: pid_t) -> [String]? {
    lock.lock(); defer { lock.unlock() }
    guard let entry = byPid[pid], CFAbsoluteTimeGetCurrent() - entry.ts < ttl else { return nil }
    return entry.items
  }

  func set(_ pid: pid_t, items: [String]) {
    lock.lock()
    byPid[pid] = (CFAbsoluteTimeGetCurrent(), items)
    lock.unlock()
  }
}

func collectAXSummary(_ pid: pid_t) -> (hints: [String], menuShortcuts: [String], windowFrames: [[Double]]) {
  let axApp = AXUIElementCreateApplication(pid)
  // Prevent sluggish or hung Accessibility responders from stalling capture for hundreds of ms
  AXUIElementSetMessagingTimeout(axApp, 0.08)
  let deadline = CFAbsoluteTimeGetCurrent() + 0.075
  var hints: [String] = []
  var frames: [[Double]] = []
  var shortcuts: [String] = []

  var wv: CFTypeRef?
  if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &wv) == .success,
     let wins = wv as? [AXUIElement] {
    func walk(_ el: AXUIElement, _ d: Int) {
      if d > 7 || hints.count >= 40 || CFAbsoluteTimeGetCurrent() >= deadline { return }
      for k in [kAXTitleAttribute as String, kAXDescriptionAttribute as String, kAXValueAttribute as String] {
        var sv: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, k as CFString, &sv) == .success,
           let s = (sv as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !s.isEmpty, s.count <= 80 {
          if !hints.contains(s) { hints.append(s) }
        }
      }
      var cv: CFTypeRef?
      if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &cv) == .success,
         let ch = cv as? [AXUIElement] {
        for c in ch.prefix(32) {
          if CFAbsoluteTimeGetCurrent() >= deadline { break }
          walk(c, d + 1)
        }
      }
    }
    for w in wins.prefix(4) {
      var fv: CFTypeRef?
      if AXUIElementCopyAttributeValue(w, "AXFrame" as CFString, &fv) == .success {
        var r = CGRect.zero
        if AXValueGetValue(fv as! AXValue, .cgRect, &r), r.width > 80, r.height > 60 {
          frames.append([Double(r.origin.x), Double(r.origin.y), Double(r.size.width), Double(r.size.height)])
        }
      }
      walk(w, 0)
    }
  }

  if let cachedShortcuts = MenuShortcutCache.shared.get(pid) {
    shortcuts = cachedShortcuts
  } else {
    let menuDeadline = CFAbsoluteTimeGetCurrent() + 0.085
    var mbVal: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXMenuBarAttribute as CFString, &mbVal) == .success, let mb = mbVal {
      func walkMenu(_ el: AXUIElement, _ prefix: String, _ d: Int) {
        if d > 4 || shortcuts.count >= 40 || CFAbsoluteTimeGetCurrent() >= menuDeadline { return }
        var tv: CFTypeRef?
        let title = (AXUIElementCopyAttributeValue(el, kAXTitleAttribute as CFString, &tv) == .success ? (tv as? String) : nil) ?? ""
        if title == "Apple" { return }
        var cmdVal: CFTypeRef?
        let cmd = (AXUIElementCopyAttributeValue(el, "AXMenuItemCmdChar" as CFString, &cmdVal) == .success ? (cmdVal as? String) : nil) ?? ""
        let path = prefix.isEmpty ? title : (title.isEmpty ? prefix : "\(prefix) > \(title)")
        if !cmd.isEmpty, !title.isEmpty {
          var enVal: CFTypeRef?
          let enabled = (AXUIElementCopyAttributeValue(el, kAXEnabledAttribute as CFString, &enVal) == .success ? (enVal as? Bool) : nil) ?? true
          if enabled {
            shortcuts.append("\(path) [Cmd+\(cmd)]")
          }
        }
        var cv: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &cv) == .success,
           let ch = cv as? [AXUIElement] {
          for c in ch {
            if CFAbsoluteTimeGetCurrent() >= menuDeadline { break }
            walkMenu(c, path, d + 1)
          }
        }
      }
      walkMenu(mb as! AXUIElement, "", 0)
      MenuShortcutCache.shared.set(pid, items: shortcuts)
    }
  }

  return (hints, shortcuts, frames)
}

/// Draw a lightweight, high-precision normalized 0..1000 coordinate grid & edge ruler onto a screenshot
/// for the vision model (never shown on the user's real screen; frameDiff is computed on the raw image first).
func drawCoordinateGridOverlay(
  image: CGImage,
  nx1: Double,
  ny1: Double,
  nx2: Double,
  ny2: Double
) -> CGImage {
  let w = image.width
  let h = image.height
  guard w > 40, h > 40 else { return image }
  let spanX = max(1.0, nx2 - nx1)
  let spanY = max(1.0, ny2 - ny1)

  guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: w,
    pixelsHigh: h,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
  ) else { return image }

  guard let gctx = NSGraphicsContext(bitmapImageRep: rep) else { return image }
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = gctx
  let cg = gctx.cgContext

  // Draw raw screenshot first (CGContext origin is bottom-left)
  cg.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))

  // Flip coordinate system to top-left origin so y=0 is top, y=1000 is bottom
  cg.saveGState()
  cg.translateBy(x: 0, y: CGFloat(h))
  cg.scaleBy(x: 1, y: -1)

  // Choose clean step based on span (100/50 for full window, 25/10 for zoomed crop)
  let majorStepX: Double = spanX <= 220 ? 20 : (spanX <= 450 ? 50 : 100)
  let minorStepX: Double = majorStepX / 2.0
  let majorStepY: Double = spanY <= 220 ? 20 : (spanY <= 450 ? 50 : 100)
  let minorStepY: Double = majorStepY / 2.0

  // Minor faint dashed lines
  cg.setStrokeColor(NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.11).cgColor)
  cg.setLineWidth(0.75)
  cg.setLineDash(phase: 0, lengths: [3, 4])
  var vx = ceil(nx1 / minorStepX) * minorStepX
  while vx < nx2 {
    if abs(vx.truncatingRemainder(dividingBy: majorStepX)) > 0.01 {
      let px = CGFloat((vx - nx1) / spanX) * CGFloat(w)
      cg.move(to: CGPoint(x: px, y: 0))
      cg.addLine(to: CGPoint(x: px, y: CGFloat(h)))
    }
    vx += minorStepX
  }
  var vy = ceil(ny1 / minorStepY) * minorStepY
  while vy < ny2 {
    if abs(vy.truncatingRemainder(dividingBy: majorStepY)) > 0.01 {
      let py = CGFloat((vy - ny1) / spanY) * CGFloat(h)
      cg.move(to: CGPoint(x: 0, y: py))
      cg.addLine(to: CGPoint(x: CGFloat(w), y: py))
    }
    vy += minorStepY
  }
  cg.strokePath()

  // Major cyan grid lines
  cg.setLineDash(phase: 0, lengths: [])
  cg.setStrokeColor(NSColor(srgbRed: 0.0, green: 0.90, blue: 1.0, alpha: 0.24).cgColor)
  cg.setLineWidth(1.0)
  vx = ceil(nx1 / majorStepX) * majorStepX
  while vx < nx2 {
    if vx > nx1 + 1 {
      let px = CGFloat((vx - nx1) / spanX) * CGFloat(w)
      cg.move(to: CGPoint(x: px, y: 0))
      cg.addLine(to: CGPoint(x: px, y: CGFloat(h)))
    }
    vx += majorStepX
  }
  vy = ceil(ny1 / majorStepY) * majorStepY
  while vy < ny2 {
    if vy > ny1 + 1 {
      let py = CGFloat((vy - ny1) / spanY) * CGFloat(h)
      cg.move(to: CGPoint(x: 0, y: py))
      cg.addLine(to: CGPoint(x: CGFloat(w), y: py))
    }
    vy += majorStepY
  }
  cg.strokePath()
  cg.restoreGState()

  // Edge coordinate labels in upright (unflipped) AppKit coordinates
  let font = NSFont.monospacedSystemFont(ofSize: 11, weight: .bold)
  let attrs: [NSAttributedString.Key: Any] = [
    .font: font,
    .foregroundColor: NSColor(srgbRed: 0.35, green: 0.96, blue: 1.0, alpha: 0.98),
  ]
  let pillBg = NSColor(srgbRed: 0.03, green: 0.06, blue: 0.12, alpha: 0.80).cgColor

  // topY is distance from top edge (0..h); convert to bottom-left AppKit Y
  func drawLabel(_ text: String, x: CGFloat, topY: CGFloat) {
    let ns = text as NSString
    let sz = ns.size(withAttributes: attrs)
    let appY = CGFloat(h) - topY - sz.height
    let rect = CGRect(x: x - 2, y: appY - 1, width: sz.width + 4, height: sz.height + 2)
    cg.setFillColor(pillBg)
    cg.fill(rect)
    ns.draw(at: NSPoint(x: x, y: appY), withAttributes: attrs)
  }

  // Top & bottom X-axis labels
  vx = ceil(nx1 / majorStepX) * majorStepX
  while vx < nx2 {
    if vx > nx1 + 1 {
      let px = CGFloat((vx - nx1) / spanX) * CGFloat(w)
      let label = "\(Int(vx.rounded()))"
      drawLabel(label, x: min(CGFloat(w) - 28, max(2, px + 2)), topY: 2)
      drawLabel(label, x: min(CGFloat(w) - 28, max(2, px + 2)), topY: CGFloat(h) - 16)
    }
    vx += majorStepX
  }

  // Left & right Y-axis labels
  vy = ceil(ny1 / majorStepY) * majorStepY
  while vy < ny2 {
    if vy > ny1 + 1 {
      let py = CGFloat((vy - ny1) / spanY) * CGFloat(h)
      let label = "\(Int(vy.rounded()))"
      drawLabel(label, x: 2, topY: min(CGFloat(h) - 16, max(16, py + 2)))
      drawLabel(label, x: CGFloat(w) - 28, topY: min(CGFloat(h) - 16, max(16, py + 2)))
    }
    vy += majorStepY
  }

  NSGraphicsContext.restoreGraphicsState()
  return rep.cgImage ?? image
}

func captureAppRegion(
  bundleId: String,
  targetPid: pid_t? = nil,
  maxDimension: Double,
  jpegQuality: Double = 0.84,
  outPath: String?,
  includeAX: Bool = true,
  drawGrid: Bool = true,
  cropNorm: [Double]? = nil
) async -> [String: Any] {
  guard let app = findTargetApp(bundleId, pid: targetPid) else {
    var errResp: [String: Any] = ["ok": false, "error": targetPid != nil ? "pid_not_running_or_bundle_mismatch" : "app_not_running", "bundleId": bundleId]
    if let p = targetPid { errResp["pid"] = p }
    return errResp
  }
  let pid = app.processIdentifier
  let summary: (hints: [String], menuShortcuts: [String], windowFrames: [[Double]]) =
    includeAX ? collectAXSummary(pid) : ([], [], [])

  do {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    let appWins = content.windows.filter {
      $0.owningApplication?.processID == pid && $0.frame.width > 160 && $0.frame.height > 100 && $0.windowLayer == 0
    }
    guard let mainWin = appWins.max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) else {
      return ["ok": false, "error": "no_visible_window", "bundleId": bundleId]
    }
    var unionRect = mainWin.frame
    if !backgroundMode {
      for w in appWins { unionRect = unionRect.union(w.frame) }
    }

    let center = CGPoint(x: unionRect.midX, y: unionRect.midY)
    let disp = content.displays.first(where: { $0.frame.contains(center) }) ?? content.displays.first!
    let clipped = backgroundMode ? mainWin.frame : unionRect.intersection(disp.frame)
    if !backgroundMode {
      HUD.shared.moveToDisplayHostingQuartz(x: clipped.origin.x, width: clipped.width, y: clipped.origin.y)
    }

    var nx1 = 0.0, ny1 = 0.0, nx2 = 1000.0, ny2 = 1000.0
    if let c = cropNorm, c.count == 4 {
      nx1 = max(0.0, min(990.0, c[0]))
      ny1 = max(0.0, min(990.0, c[1]))
      nx2 = max(nx1 + 10.0, min(1000.0, c[2]))
      ny2 = max(ny1 + 10.0, min(1000.0, c[3]))
    }

    let subRect = CGRect(
      x: clipped.origin.x + (nx1 / 1000.0) * clipped.width,
      y: clipped.origin.y + (ny1 / 1000.0) * clipped.height,
      width: ((nx2 - nx1) / 1000.0) * clipped.width,
      height: ((ny2 - ny1) / 1000.0) * clipped.height
    )

    let localRect = CGRect(
      x: subRect.origin.x - (backgroundMode ? mainWin.frame.minX : disp.frame.minX),
      y: subRect.origin.y - (backgroundMode ? mainWin.frame.minY : disp.frame.minY),
      width: subRect.width,
      height: subRect.height
    )

    let myPid = ProcessInfo.processInfo.processIdentifier
    let myWins = content.windows.filter { $0.owningApplication?.processID == myPid }
    let filter = backgroundMode ? SCContentFilter(desktopIndependentWindow: mainWin) : SCContentFilter(display: disp, excludingWindows: myWins)

    let isCropped = (nx1 > 0 || ny1 > 0 || nx2 < 1000 || ny2 < 1000)
    // For cropped magnifier views, render at 2x Retina native detail up to maxDimension
    let capScale: CGFloat = isCropped
      ? min(2.0, CGFloat(maxDimension) / max(localRect.width, localRect.height))
      : min(1.0, CGFloat(maxDimension) / max(localRect.width, localRect.height))
    let cfg = SCStreamConfiguration()
    if backgroundMode { cfg.ignoreShadowsSingleWindow = true }
    cfg.sourceRect = localRect
    cfg.width = max(1, Int((localRect.width * capScale).rounded()))
    cfg.height = max(1, Int((localRect.height * capScale).rounded()))
    cfg.scalesToFit = true
    cfg.showsCursor = false

    let rawImg: CGImage
    do {
      rawImg = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
    } catch let error as NSError where backgroundMode && error.domain == SCStreamErrorDomain && error.code == -3811 {
      // A desktop-independent stream can fail even while the window is visible.
      // Use the same window ID exclusively, never the desktop or another instance.
      guard disp.frame.contains(mainWin.frame), mainWin.isOnScreen,
            mainWin.owningApplication?.processID == pid else { throw error }
      let isolated = SCContentFilter(display: disp, including: [mainWin])
      cfg.sourceRect = subRect.offsetBy(dx: -disp.frame.minX, dy: -disp.frame.minY)
      if #available(macOS 14.2, *) { cfg.includeChildWindows = false }
      rawImg = try await SCScreenshotManager.captureImage(contentFilter: isolated, configuration: cfg)
    }
    let frameKey = backgroundMode ? "\(pid)#\(mainWin.windowID)" : (targetPid != nil ? "\(bundleId)#\(pid)" : bundleId)
    let frameDiff = isCropped ? -1.0 : FrameDiffTracker.shared.computeAndStore(bundleId: frameKey, image: rawImg)
    let outImg = drawGrid ? drawCoordinateGridOverlay(image: rawImg, nx1: nx1, ny1: ny1, nx2: nx2, ny2: ny2) : rawImg

    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
      return ["ok": false, "error": "jpeg_encode_failed"]
    }
    let clampedQuality = max(0.45, min(0.95, jpegQuality))
    let opts: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: clampedQuality]
    CGImageDestinationAddImage(dest, outImg, opts as CFDictionary)
    CGImageDestinationFinalize(dest)

    if let path = outPath, !path.isEmpty {
      try (data as Data).write(to: URL(fileURLWithPath: path))
    }

    var resp: [String: Any] = [
      "ok": true,
      "bundleId": bundleId,
      "pid": pid,
      "region": [Double(clipped.origin.x), Double(clipped.origin.y), Double(clipped.width), Double(clipped.height)],
      "imageSize": [outImg.width, outImg.height],
      "bytes": data.length,
      "frameDiff": (frameDiff * 100).rounded() / 100,
      "axHints": summary.hints,
      "menuShortcuts": summary.menuShortcuts,
      "jpegBase64": (data as Data).base64EncodedString(),
    ]
    if backgroundMode {
      let winId = mainWin.windowID
      let winFrame = mainWin.frame
      resp["windowId"] = winId
      if persistentCursor {
        DispatchQueue.main.async {
          BackgroundCursor.shared.showWindow(id: winId, frame: winFrame, at: nil, symbol: "eye.fill")
        }
      }
    }
    if isCropped {
      resp["crop"] = [nx1, ny1, nx2, ny2]
    }
    return resp
  } catch {
    return ["ok": false, "error": "\(error)"]
  }
}

func emitJSON(_ dict: [String: Any]) {
  let d = try! JSONSerialization.data(withJSONObject: dict)
  FileHandle.standardOutput.write(d)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

func abortedResponse() -> [String: Any] {
  ["ok": false, "aborted": true, "error": "emergency_stop_double_esc"]
}

// MARK: - Main NDJSON Loop

let nsApp = NSApplication.shared
nsApp.setActivationPolicy(.accessory)
SafetyController.shared.startEventTap()

DispatchQueue.global(qos: .userInitiated).async {
  // Wait only between commands. A slow capture, drag or human pause must never be
  // interrupted by the idle deadline. Keep stdio from reading ahead past poll().
  setvbuf(stdin, nil, _IONBF, 0)
  var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
  var stopped = false
  var observedEpoch: UInt64?
  while true {
    let ready = poll(&input, 1, stopped ? 1500 : 60000)
    if ready < 0 && errno == EINTR { continue }
    guard ready > 0, let line = readLine() else { break }
    stopped = false
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let raw = trimmed.data(using: .utf8),
          let req = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
          let command = req["cmd"] as? String else {
      emitJSON(["ok": false, "error": "invalid_json"])
      continue
    }

    var cmd = command
    var window: BackgroundWindow?
    if backgroundMode && command != "quit" {
      guard command == "background", let action = req["action"] as? String,
            action != "activate", action != "move" else {
        emitJSON(["ok": false, "error": "unsupported_background_command"])
        continue
      }
      cmd = action
      if ["click", "drag", "scroll", "key", "type"].contains(cmd) {
        if cooperative {
          if SafetyController.shared.aborted { emitJSON(abortedResponse()); continue }
          guard observedEpoch != nil else {
            emitJSON(["ok":false, "error":"human_input_before_dispatch_reobserve"])
            continue
          }
          if focusWhenIdle {
            let state = SafetyController.shared.activityState
            guard state.quiet, observedEpoch == state.epoch else {
              emitJSON(["ok":false, "error":"human_input_before_dispatch_reobserve"])
              continue
            }
          }
        }
        guard setWindowLocation != nil else {
          emitJSON(["ok": false, "error": "background_input_unsupported_on_this_macos"])
          continue
        }
        guard let target = BackgroundWindow(req) else {
          emitJSON(["ok": false, "error": "background_target_active_or_changed_reobserve"])
          continue
        }
        let targetFrontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid
        if cooperative && !focusWhenIdle && targetFrontmost {
          let state = SafetyController.shared.activityState
          guard state.quiet, observedEpoch == state.epoch else {
            emitJSON(["ok":false, "error":"human_input_before_dispatch_reobserve"])
            continue
          }
        }
        if focusWhenIdle && !targetFrontmost {
          emitJSON(["ok":false,"error":"cooperative_focus_changed_reobserve"])
          continue
        }
        window = target
      }
    }
    if let hudText = req["hud"] as? String, !hudText.isEmpty {
      HUD.shared.show(hudText, saveActive: true)
    }

    switch cmd {
    case "ping":
      emitJSON([
        "ok": true,
        "aborted": SafetyController.shared.aborted,
        "accessibilityTrusted": AXIsProcessTrusted(),
        "screenRecordingGranted": CGPreflightScreenCaptureAccess(),
      ])

    case "reset_abort":
      if cooperative && SafetyController.shared.aborted { emitJSON(abortedResponse()); continue }
      SafetyController.shared.resetAbort()
      if let t = req["hud"] as? String {
        HUD.shared.show(t, saveActive: true)
      }
      emitJSON(["ok": true, "aborted": false])

    case "apps":
      emitJSON([
        "ok": true,
        "accessibilityTrusted": AXIsProcessTrusted(),
        "screenRecordingGranted": CGPreflightScreenCaptureAccess(),
        "apps": listRegularApps(),
      ])

    case "status":
      if let text = req["text"] as? String {
        // Already-running MCP hosts may still send the 0.1.6 status-only stop.
        stopped = req["stopped"] as? Bool == true || text.hasPrefix("⏹ Screendive 已停止:")
        HUD.shared.show(text, transient: stopped)
      }
      emitJSON(["ok": true])

    case "hide_hud":
      stopped = req["stopped"] as? Bool == true
      if backgroundMode { DispatchQueue.main.sync { BackgroundCursor.shared.hide() } }
      HUD.shared.hide()
      emitJSON(["ok": true])

    case "activate":
      if SafetyController.shared.aborted { emitJSON(abortedResponse()); continue }
      let bid = (req["bundleId"] as? String) ?? ""
      let reqPid = (req["pid"] as? NSNumber).map { pid_t($0.int32Value) }
      let launchIfNeeded = reqPid == nil ? ((req["launch"] as? Bool) ?? true) : false
      var target = findTargetApp(bid, pid: reqPid)
      if target == nil, launchIfNeeded, let appUrl = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bid) {
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = true
        let sem = DispatchSemaphore(value: 0)
        NSWorkspace.shared.openApplication(at: appUrl, configuration: cfg) { _, _ in sem.signal() }
        _ = sem.wait(timeout: .now() + 8.0)
        for _ in 0..<15 {
          target = findTargetApp(bid)
          if target != nil { break }
          Thread.sleep(forTimeInterval: 0.3)
        }
      }
      guard let app = target else {
        var errResp: [String: Any] = [
          "ok": false,
          "error": reqPid != nil ? "pid_not_running_or_bundle_mismatch" : "app_not_found_or_not_running",
          "bundleId": bid,
        ]
        if let p = reqPid { errResp["pid"] = p }
        emitJSON(errResp)
        continue
      }
      if !app.isActive {
        app.activate()
        let axApp = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        Thread.sleep(forTimeInterval: 0.22)
      }
      let fast = (req["fast"] as? Bool) ?? false
      if fast {
        emitJSON([
          "ok": true,
          "bundleId": bid,
          "pid": app.processIdentifier,
          "name": app.localizedName ?? "",
        ])
      } else {
        let summary = collectAXSummary(app.processIdentifier)
        emitJSON([
          "ok": true,
          "bundleId": bid,
          "pid": app.processIdentifier,
          "name": app.localizedName ?? "",
          "axHints": summary.hints,
          "menuShortcuts": summary.menuShortcuts,
          "windowFrames": summary.windowFrames,
        ])
      }

    case "capture":
      let bid = (req["bundleId"] as? String) ?? ""
      let reqPid = (req["pid"] as? NSNumber).map { pid_t($0.int32Value) }
      let maxDim = (req["maxDimension"] as? NSNumber)?.doubleValue ?? 1344.0
      let jpegQuality = (req["quality"] as? NSNumber)?.doubleValue ?? 0.84
      let outPath = req["path"] as? String
      let includeAX = (req["includeAX"] as? Bool) ?? true
      let drawGrid = (req["grid"] as? Bool) ?? true
      var cropNorm: [Double]? = nil
      if let rawCrop = req["crop"] as? [NSNumber], rawCrop.count == 4 {
        cropNorm = rawCrop.map { $0.doubleValue }
      }
      // Acquire focus only before an observation. Never activate between a
      // verified frame and its action, or switch a user who is still working.
      if focusWhenIdle, let id = reqPid, !bid.isEmpty, let app = findTargetApp(bid, pid: id),
         !app.isActive, SafetyController.shared.activityState.quiet {
        app.activate()
        Thread.sleep(forTimeInterval: 0.25)
      }
      let epoch = SafetyController.shared.activityState.epoch
      let sem = DispatchSemaphore(value: 0)
      var out: [String: Any] = [:]
      Task {
        out = await captureAppRegion(
          bundleId: bid,
          targetPid: reqPid,
          maxDimension: maxDim,
          jpegQuality: jpegQuality,
          outPath: outPath,
          includeAX: includeAX,
          drawGrid: drawGrid,
          cropNorm: cropNorm
        )
        sem.signal()
      }
      sem.wait()
      observedEpoch = (out["ok"] as? Bool == true) ? epoch : nil
      emitJSON(out)

    case "move":
      if SafetyController.shared.aborted { emitJSON(abortedResponse()); continue }
      let x = (req["x"] as? NSNumber)?.doubleValue ?? 0
      let y = (req["y"] as? NSNumber)?.doubleValue ?? 0
      let ms = (req["durationMs"] as? NSNumber)?.intValue ?? 180
      SafetyController.shared.setBusy(true)
      let ok = smoothMove(to: CGPoint(x: x, y: y), durationMs: ms)
      SafetyController.shared.setBusy(false)
      emitJSON(ok ? ["ok": true] : abortedResponse())

    case "click":
      if SafetyController.shared.aborted { emitJSON(abortedResponse()); continue }
      let x = (req["x"] as? NSNumber)?.doubleValue ?? 0
      let y = (req["y"] as? NSNumber)?.doubleValue ?? 0
      let right = ((req["button"] as? String) == "right")
      let count = (req["count"] as? NSNumber)?.intValue ?? 1
      let mods = (req["mods"] as? [String]) ?? []
      SafetyController.shared.setBusy(true)
      let ok = performClick(at: CGPoint(x: x, y: y), right: right, count: count, mods: mods, window: window)
      SafetyController.shared.setBusy(false)
      emitJSON(ok ? ["ok": true] : abortedResponse())

    case "drag":
      if SafetyController.shared.aborted { emitJSON(abortedResponse()); continue }
      var pts: [CGPoint] = []
      if let rawPts = req["points"] as? [[NSNumber]], rawPts.count >= 2 {
        pts = rawPts.compactMap { $0.count >= 2 ? CGPoint(x: $0[0].doubleValue, y: $0[1].doubleValue) : nil }
      } else {
        let x1 = (req["x1"] as? NSNumber)?.doubleValue ?? 0
        let y1 = (req["y1"] as? NSNumber)?.doubleValue ?? 0
        let x2 = (req["x2"] as? NSNumber)?.doubleValue ?? 0
        let y2 = (req["y2"] as? NSNumber)?.doubleValue ?? 0
        pts = [CGPoint(x: x1, y: y1), CGPoint(x: x2, y: y2)]
      }
      let ms = (req["durationMs"] as? NSNumber)?.intValue ?? 520
      SafetyController.shared.setBusy(true)
      let ok = performDrag(points: pts, durationMs: ms, window: window)
      SafetyController.shared.setBusy(false)
      emitJSON(ok ? ["ok": true] : abortedResponse())

    case "scroll":
      if SafetyController.shared.aborted { emitJSON(abortedResponse()); continue }
      let dx = Int32((req["dx"] as? NSNumber)?.intValue ?? 0)
      let dy = Int32((req["dy"] as? NSNumber)?.intValue ?? 0)
      var pt: CGPoint? = nil
      if let x = (req["x"] as? NSNumber)?.doubleValue, let y = (req["y"] as? NSNumber)?.doubleValue {
        pt = CGPoint(x: x, y: y)
      }
      SafetyController.shared.setBusy(true)
      let ok = performScroll(at: pt, dx: dx, dy: dy, window: window)
      SafetyController.shared.setBusy(false)
      emitJSON(ok ? ["ok": true] : abortedResponse())

    case "key":
      if SafetyController.shared.aborted { emitJSON(abortedResponse()); continue }
      let k = (req["key"] as? String) ?? ""
      let mods = (req["mods"] as? [String]) ?? []
      let reqPid = (req["pid"] as? NSNumber).map { pid_t($0.int32Value) }
      var targetPid = window?.pid
      if !backgroundMode && (req["background"] as? Bool) == true {
        if let explicitPid = reqPid {
          targetPid = findTargetApp((req["bundleId"] as? String) ?? "", pid: explicitPid)?.processIdentifier
        } else if let bid = req["bundleId"] as? String, !bid.isEmpty {
          targetPid = findTargetApp(bid)?.processIdentifier
        }
        if targetPid == nil {
          emitJSON(["ok": false, "error": "background_target_missing"])
          continue
        }
      }
      SafetyController.shared.setBusy(true)
      let ok = performKey(k, mods: mods, pid: targetPid, window: window)
      if ok, let window {
        DispatchQueue.main.async { BackgroundCursor.shared.show(window, at: nil, symbol: "keyboard.fill") }
      }
      SafetyController.shared.setBusy(false)
      emitJSON(ok ? ["ok": true] : abortedResponse())

    case "type":
      if SafetyController.shared.aborted { emitJSON(abortedResponse()); continue }
      let t = (req["text"] as? String) ?? ""
      var previousApp: NSRunningApplication?
      if let window, focusForType, !t.isEmpty {
        let front = NSWorkspace.shared.frontmostApplication
        if front?.processIdentifier != window.pid {
          let state = SafetyController.shared.activityState
          guard state.quiet, observedEpoch == state.epoch else {
            emitJSON(["ok": false, "error": "human_input_before_dispatch_reobserve"])
            continue
          }
          if let targetApp = NSRunningApplication(processIdentifier: window.pid) {
            previousApp = front
            targetApp.activate()
            Thread.sleep(forTimeInterval: 0.14)
          }
        }
      }
      SafetyController.shared.setBusy(true)
      if let window, !t.isEmpty {
        DispatchQueue.main.async { BackgroundCursor.shared.show(window, at: nil, symbol: "keyboard.fill") }
      }
      let ok = window.map { typeBackground(t, window: $0) } ?? performTypeText(t)
      SafetyController.shared.setBusy(false)
      if let prev = previousApp, !prev.isTerminated {
        Thread.sleep(forTimeInterval: 0.08)
        prev.activate()
      }
      emitJSON(ok ? ["ok": true] : abortedResponse())

    case "quit":
      if backgroundMode { DispatchQueue.main.sync { BackgroundCursor.shared.hide() } }
      HUD.shared.hide()
      emitJSON(["ok": true])
      DispatchQueue.main.async { exit(0) }

    default:
      emitJSON(["ok": false, "error": "unknown_cmd:\(cmd)"])
    }
  }
  DispatchQueue.main.async { exit(0) }
}

nsApp.run()
