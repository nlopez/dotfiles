// lidmute: mutes the default audio output while the lid is closed and no
// external display is active, and restores the device's volume and mute state
// when the lid opens or an external display becomes active.
//
// It reacts to IOPMrootDomain's clamshell messages and to CoreGraphics display
// reconfigurations; nothing is polled. The saved state lives in a file, so a
// restart while the lid is closed still restores it.

import AudioToolbox
import CoreAudio
import CoreGraphics
import Foundation
import IOKit

setvbuf(stdout, nil, _IOLBF, 0)

func log(_ message: String) {
    print("\(Date().formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true, timeZone: .current))) \(message)")
}

// MARK: Lid and displays

// kIOPMMessageClamshellStateChange, iokit_family_msg(sub_iokit_powermanagement,
// 0x100), which Swift doesn't import. Bit 0 of its argument is set while the
// lid is closed.
let clamshellStateChange: natural_t = 0xE003_4100

let rootDomain = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))

func lidClosed() -> Bool? {
    IORegistryEntryCreateCFProperty(rootDomain, "AppleClamshellState" as CFString, kCFAllocatorDefault, 0)?
        .takeRetainedValue() as? Bool
}

func externalDisplayActive() -> Bool {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return false }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return false }
    return ids.prefix(Int(count)).contains { CGDisplayIsBuiltin($0) == 0 }
}

// MARK: Audio

let system = AudioObjectID(kAudioObjectSystemObject)

func address(_ selector: AudioObjectPropertySelector,
             _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeOutput) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

let volumeAddress = address(kAudioHardwareServiceDeviceProperty_VirtualMainVolume)
let muteAddress = address(kAudioDevicePropertyMute)

func get<T: BitwiseCopyable>(_ object: AudioObjectID, _ address: AudioObjectPropertyAddress, _ initial: T) -> T? {
    var address = address
    var value = initial
    var size = UInt32(MemoryLayout<T>.size)
    guard AudioObjectHasProperty(object, &address),
          AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value) == noErr else { return nil }
    return value
}

@discardableResult
func set<T: BitwiseCopyable>(_ object: AudioObjectID, _ address: AudioObjectPropertyAddress, _ value: T) -> Bool {
    var address = address
    var value = value
    var settable: DarwinBoolean = false
    guard AudioObjectHasProperty(object, &address),
          AudioObjectIsPropertySettable(object, &address, &settable) == noErr, settable.boolValue else { return false }
    return AudioObjectSetPropertyData(object, &address, 0, nil, UInt32(MemoryLayout<T>.size), &value) == noErr
}

func uid(of device: AudioObjectID) -> String? {
    var address = address(kAudioDevicePropertyDeviceUID, kAudioObjectPropertyScopeGlobal)
    var uid: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &uid) == noErr, let uid else { return nil }
    return uid.takeRetainedValue() as String
}

func defaultOutput() -> AudioObjectID? {
    let device = get(system, address(kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal),
                     AudioObjectID(kAudioObjectUnknown))
    return device == AudioObjectID(kAudioObjectUnknown) ? nil : device
}

func device(withUID wanted: String) -> AudioObjectID? {
    var address = address(kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return nil }
    var devices = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &devices) == noErr else { return nil }
    return devices.first { uid(of: $0) == wanted }
}

// MARK: Saved state

struct Saved: Codable {
    var uid: String
    var volume: Float32?
    var muted: Bool
}

let stateFile = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent(".local/state/lidmute/saved.json")

func loadSaved() -> Saved? {
    try? JSONDecoder().decode(Saved.self, from: Data(contentsOf: stateFile))
}

func store(_ saved: Saved?) {
    do {
        if let saved {
            try FileManager.default.createDirectory(at: stateFile.deletingLastPathComponent(),
                                                    withIntermediateDirectories: true)
            try JSONEncoder().encode(saved).write(to: stateFile, options: .atomic)
        } else if FileManager.default.fileExists(atPath: stateFile.path) {
            try FileManager.default.removeItem(at: stateFile)
        }
    } catch {
        log("can't update \(stateFile.path): \(error)")
    }
}

func describe(_ volume: Float32?, _ muted: Bool) -> String {
    "volume \(volume.map { String(format: "%.3f", $0) } ?? "n/a"), muted \(muted)"
}

func mute() {
    guard loadSaved() == nil else { return } // already muted by lidmute
    guard let device = defaultOutput(), let uid = uid(of: device) else {
        log("no default output device to mute")
        return
    }
    let saved = Saved(uid: uid, volume: get(device, volumeAddress, Float32(0)),
                      muted: (get(device, muteAddress, UInt32(0)) ?? 0) != 0)
    store(saved)
    // Some devices have no mute control; fall back to zero volume.
    if set(device, muteAddress, UInt32(1)) || set(device, volumeAddress, Float32(0)) {
        log("muted \(uid), was \(describe(saved.volume, saved.muted))")
    } else {
        log("\(uid) has no settable mute or volume")
    }
}

func restore() {
    guard let saved = loadSaved() else { return }
    store(nil)
    guard let device = device(withUID: saved.uid) else {
        log("\(saved.uid) is gone; nothing to restore")
        return
    }
    if let volume = saved.volume { set(device, volumeAddress, volume) }
    set(device, muteAddress, UInt32(saved.muted ? 1 : 0))
    log("restored \(saved.uid) to \(describe(saved.volume, saved.muted))")
}

func update(lidClosed closed: Bool) {
    if closed && !externalDisplayActive() { mute() } else { restore() }
}

// MARK: Main

guard rootDomain != IO_OBJECT_NULL, let closed = lidClosed() else {
    log("this Mac has no lid")
    exit(0)
}

guard let port = IONotificationPortCreate(kIOMainPortDefault) else {
    log("IONotificationPortCreate failed")
    exit(1)
}
CFRunLoopAddSource(CFRunLoopGetMain(), IONotificationPortGetRunLoopSource(port).takeUnretainedValue(), .defaultMode)
var notifier: io_object_t = 0
let result = IOServiceAddInterestNotification(port, rootDomain, kIOGeneralInterest, { _, _, type, argument in
    guard type == clamshellStateChange else { return }
    let closed = UInt(bitPattern: argument) & 1 != 0
    log("lid \(closed ? "closed" : "opened")")
    update(lidClosed: closed)
}, nil, &notifier)
guard result == KERN_SUCCESS else {
    log("IOServiceAddInterestNotification failed: \(result)")
    exit(1)
}

// Plugging in or unplugging a display while the lid is closed.
CGDisplayRegisterReconfigurationCallback({ _, flags, _ in
    guard !flags.contains(.beginConfigurationFlag), let closed = lidClosed() else { return }
    update(lidClosed: closed)
}, nil)

log("started, lid \(closed ? "closed" : "open")")
update(lidClosed: closed)
CFRunLoopRun()
