// Android emulator operator: installs a build on the connected emulator or
// device, launches it, runs a monkey stress pass, and reports crashes with
// screenshots saved next to the task's scratch folder. Needs the Android
// platform tools on this machine (adb on PATH or WORKER_ADB) and a running
// emulator or a plugged-in device with USB debugging.
//
// Environment
//   WORKER_ADB            adb command (default: adb)
//   WORKER_APK            path or https URL of the APK to install (else read from the task text)
//   WORKER_APP_ID         application id, e.g. com.pairharbor.app (else read from the task text)
//   WORKER_MONKEY_EVENTS  monkey events to send (default 500)
//   WORKER_DEVICE         serial to target when several are attached

import { createWriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";

const handler = {
  name: "android-emulator",
  description: "Installs and exercises an Android build on the emulator, reporting crashes and screenshots.",
  accepts: (task) =>
    task.skills.some((s) => /android|emulator|mobile|apk|espresso/i.test(s.name)) ||
    /android|apk|emulator/i.test(`${task.title} ${task.description}`),

  async run({ task, workdir, log, exec, env }) {
    const adb = env.WORKER_ADB || "adb";
    const serial = env.WORKER_DEVICE ? ["-s", env.WORKER_DEVICE] : [];
    const sh = (args, opts) => exec(adb, [...serial, ...args], { timeout: 300000, ...opts });
    const text = `${task.title}\n${task.description}`;

    // What to test: an APK and its application id, from env or the task text.
    const apk = env.WORKER_APK || /(https?:\/\/\S+\.apk|\S+\.apk)/i.exec(text)?.[1] || null;
    const appId = env.WORKER_APP_ID || /\b([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){2,})\b/.exec(text)?.[1] || null;
    if (!appId) {
      return { blocked: true, report: "No application id found. Set WORKER_APP_ID or mention it in the task (e.g. package: com.example.app)." };
    }
    const events = Number(env.WORKER_MONKEY_EVENTS) || 500;

    // A device must be attached.
    const devices = await sh(["devices"]);
    if (devices.code !== 0) return { blocked: true, report: `adb not available: ${(devices.stderr || devices.stdout).trim()}` };
    const attached = devices.stdout.split(/\r?\n/).slice(1).map((l) => l.trim()).filter((l) => /\tdevice$/.test(l));
    if (attached.length === 0) return { blocked: true, report: "No emulator or device attached (adb devices lists none in state 'device'). Start the emulator and try again." };
    const model = (await sh(["shell", "getprop", "ro.product.model"])).stdout.trim();
    const release = (await sh(["shell", "getprop", "ro.build.version.release"])).stdout.trim();
    log(`device ${attached[0].split("\t")[0]} (${model}, Android ${release})`);

    const lines = [`Device: ${model}, Android ${release} (${attached[0].split("\t")[0]}).`];

    // Install, when a build was named.
    if (apk) {
      let local = apk;
      if (/^https?:\/\//i.test(apk)) {
        local = path.join(workdir, "build.apk");
        const res = await fetch(apk);
        if (!res.ok || !res.body) return { blocked: true, report: `Could not download ${apk}: HTTP ${res.status}` };
        await pipeline(Readable.fromWeb(res.body), createWriteStream(local));
        log(`downloaded ${apk}`);
      }
      const inst = await sh(["install", "-r", local]);
      if (inst.code !== 0 || !/Success/i.test(inst.stdout + inst.stderr)) {
        return { blocked: true, report: `Install failed for ${apk}: ${(inst.stderr || inst.stdout).trim().slice(0, 800)}` };
      }
      lines.push(`Installed ${apk}.`);
    } else {
      lines.push("No APK named; tested the build already on the device.");
    }

    // Launch, screenshot, stress, screenshot, read crashes.
    await sh(["logcat", "-c"]);
    const launch = await sh(["shell", "monkey", "-p", appId, "-c", "android.intent.category.LAUNCHER", "1"]);
    if (launch.code !== 0 || /No activities found/i.test(launch.stdout + launch.stderr)) {
      return { blocked: true, report: `Could not launch ${appId}: ${(launch.stderr || launch.stdout).trim().slice(0, 500)}` };
    }
    await new Promise((r) => setTimeout(r, 3000));
    const shot = async (name) => {
      const out = await sh(["exec-out", "screencap", "-p"], { binary: true });
      const file = path.join(workdir, `${name}.png`);
      if (out.code === 0 && out.stdout.length > 0) {
        await writeFile(file, out.stdout);
        return file;
      }
      return null;
    };
    const first = await shot("launch");
    log(`monkey: ${events} events on ${appId}`);
    const monkey = await sh(["shell", "monkey", "-p", appId, "--throttle", "200", "--pct-syskeys", "0", "-v", String(events)], { timeout: 900000 });
    const last = await shot("after");
    const logcat = await sh(["logcat", "-d", "*:E"]);
    const crashLines = logcat.stdout.split(/\r?\n/).filter((l) => /FATAL EXCEPTION|ANR in|has died|Force finishing/i.test(l));
    const monkeyCrash = /\/\/ CRASH|\/\/ NOT RESPONDING/.test(monkey.stdout);
    const failed = monkeyCrash || crashLines.length > 0 || monkey.code !== 0;

    lines.push(
      `Monkey: ${events} events, exit ${monkey.code}${monkeyCrash ? ", monkey reported a crash or ANR" : ""}.`,
      failed
        ? `Result: FAIL. ${crashLines.length} error line${crashLines.length === 1 ? "" : "s"} in logcat. First lines:\n${crashLines.slice(0, 12).join("\n").slice(0, 1500)}`
        : "Result: PASS. No crash, ANR or fatal exception during the run.",
      `Screenshots: ${[first, last].filter(Boolean).join(", ") || "none captured"} (on ${process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? "this machine"}).`
    );
    return { report: lines.join("\n"), blocked: false };
  },
};

export default handler;
