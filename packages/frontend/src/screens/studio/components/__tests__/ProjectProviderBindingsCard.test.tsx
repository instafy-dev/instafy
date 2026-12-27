/** @vitest-environment jsdom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const showStatusMock = vi.hoisted(() => vi.fn());
const runtimeStateMock = vi.hoisted(() => ({
  localWorkspace: null as Record<string, unknown> | null,
}));

vi.mock("../../../../runtime/useRuntime", () => ({
  useRuntime: () => ({
    localWorkspace: runtimeStateMock.localWorkspace,
  }),
}));

vi.mock("../../../../status/useStatus", () => ({
  useStatus: () => ({
    queue: null,
    showStatus: showStatusMock,
    hideStatus: vi.fn(),
  }),
}));

import { ProjectProviderBindingsCard } from "../ProjectProviderBindingsCard";

describe("ProjectProviderBindingsCard", () => {
  let container: HTMLDivElement;
  let root: Root;

  // The lines of the "Current machine" box.
  const currentMachine = () =>
    [...(container.querySelector('[data-testid="project-hardware-current-host"]')?.children ?? [])]
      .map((line) => line.textContent)
      .join(" | ");

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    showStatusMock.mockReset();
    runtimeStateMock.localWorkspace = {
      deviceId: "device-local",
      hostname: "Taylor MacBook",
      path: "/home/example/.instafy/workspace/project-1",
      runtimeId: "runtime-local",
      status: "online",
    };
    window.__INSTAFY_RUNTIME__ = {
      getSnapshot: () => ({
        runtime: {
          activeConversationId: null,
          controllerReady: true,
          controllerProjectMissing: false,
          controllerUnavailable: false,
          controllerStreamDisconnected: false,
          controllerStreamDisconnectMessage: null,
        },
        runs: {},
        latestRunIds: {},
        leasedRunIds: {},
        pendingConversationMessages: [],
        localWorkspace: {
          deviceId: "device-local",
          hostname: "Taylor MacBook",
          path: "/home/example/.instafy/workspace/project-1",
          runtimeId: "runtime-local",
          status: "online",
        },
        runtimeStatuses: [
          {
            runtimeId: "runtime-local",
            status: "ready",
            provider: "desktop",
            idleTtlSeconds: 0,
            isLocal: true,
            isPreferred: true,
            health: "online",
            displayName: "Taylor MacBook",
          },
        ],
        preferredRuntimeId: "runtime-local",
        sessionRuntimeId: null,
        runtimeReady: true,
        runtimeEnsureError: null,
        runtimeEnsureLimit: null,
        tunnelGrants: {},
      }),
      refreshRuntimeStatuses: vi.fn(),
    };
    // jsdom does not implement matchMedia: the key is present on window but its
    // value is undefined, and vitest 4's vi.spyOn refuses a non-function target.
    // Install the stub instead of spying on something that was never there.
    const matchMedia = vi.fn(
      (query: string) =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as MediaQueryList,
    );
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: matchMedia,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete window.__INSTAFY_RUNTIME__;
    delete window.instafyDesktop;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    vi.clearAllMocks();
  });

  it("shows the space's files and machine, and offers no access grants", async () => {
    await act(async () => {
      root.render(<ProjectProviderBindingsCard projectId="project-1" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Connections");
    expect(container.textContent).toContain("Files and local hardware for this space.");
    expect(container.textContent).toContain("Space files");
    expect(container.textContent).toContain(
      "Stored in Instafy. Machines work on synced copies.",
    );
    expect(container.textContent).toContain("Copy on Taylor MacBook");
    expect(container.textContent).toContain("/home/example/.instafy/workspace/project-1");
    expect(container.textContent).toContain("Local hardware");
    expect(container.textContent).toContain("Serial devices this machine can probe on demand.");
    expect(currentMachine()).toBe(
      "Current machine | Taylor MacBook | Open Desktop on this machine to see its serial devices.",
    );
    const openDesktopLink = container.querySelector<HTMLAnchorElement>(
      '[data-testid="project-hardware-open-desktop"]',
    );
    expect(openDesktopLink?.textContent).toBe("Open in Desktop");
    expect(openDesktopLink?.getAttribute("href")).toBe("instafy://studio?projectId=project-1");
    const installDesktopLink = container.querySelector<HTMLAnchorElement>(
      '[data-testid="project-hardware-install-desktop"]',
    );
    expect(installDesktopLink?.textContent).toBe("Install Desktop");
    expect(installDesktopLink?.getAttribute("href")).toBe("/install");
    expect(installDesktopLink?.target).toBe("_blank");

    // Nothing in Instafy acts on a saved grant, so the page must not offer one,
    // and a browser can't list serial devices either.
    expect(container.textContent).not.toMatch(/grant|provider|revoke|available actions/i);
    expect(container.querySelectorAll("button, input")).toHaveLength(0);
  });

  it("says where serial devices are listed while no machine is connected", async () => {
    delete window.__INSTAFY_RUNTIME__;
    runtimeStateMock.localWorkspace = null;

    await act(async () => {
      root.render(<ProjectProviderBindingsCard projectId="project-1" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("No local copy connected");
    expect(currentMachine()).toBe(
      "Current machine | No local machine connected | Open Desktop on a computer to see its serial devices.",
    );
    expect(container.querySelector('[data-testid="project-hardware-open-desktop"]')).not.toBeNull();
    expect(container.textContent).not.toMatch(/grant|provider|revoke|available actions/i);
    expect(container.querySelectorAll("button, input")).toHaveLength(0);
  });

  it("offers a local folder binding when the Desktop bridge supports it", async () => {
    const selectProjectWorkspaceFolder = vi.fn().mockResolvedValue({
      ok: true,
      path: "/home/example/Projects/demo",
      state: "empty",
      runtimeRestartRequired: false,
    });
    const getProjectWorkspaceBinding = vi.fn().mockResolvedValue({
      path: null,
      defaultPath: "/home/example/.instafy/workspace/project-1",
    });
    window.instafyDesktop = {
      notify: vi.fn(),
      selectProjectWorkspaceFolder,
      getProjectWorkspaceBinding,
      clearProjectWorkspaceBinding: vi.fn().mockResolvedValue({ ok: true }),
    };

    await act(async () => {
      root.render(<ProjectProviderBindingsCard projectId="project-1" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getProjectWorkspaceBinding).toHaveBeenCalledWith({ projectId: "project-1" });
    expect(
      container.querySelector('[data-testid="project-workspace-folder-binding"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("Managed folder on this computer");
    expect(container.textContent).toContain("/home/example/.instafy/workspace/project-1");

    await act(async () => {
      container
        .querySelector('[data-testid="project-workspace-folder-choose"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(selectProjectWorkspaceFolder).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "project-1" }),
    );
    expect(container.textContent).toContain("Linked folder");
    expect(container.textContent).toContain("/home/example/Projects/demo");
    expect(showStatusMock).toHaveBeenCalledWith(
      "Folder linked. This computer will use it for this space's files.",
      "success",
      4000,
    );
  });

  it("asks for a restart only while this space runs on this computer, and says when a reset applies", async () => {
    const selectProjectWorkspaceFolder = vi.fn().mockResolvedValue({
      ok: true,
      path: "/home/example/Projects/demo",
      state: "linked",
      runtimeRestartRequired: true,
    });
    window.instafyDesktop = {
      notify: vi.fn(),
      selectProjectWorkspaceFolder,
      getProjectWorkspaceBinding: vi.fn().mockResolvedValue({
        path: null,
        defaultPath: "/home/example/.instafy/workspace/project-1",
      }),
      clearProjectWorkspaceBinding: vi.fn().mockResolvedValue({ ok: true }),
    };

    await act(async () => {
      root.render(<ProjectProviderBindingsCard projectId="project-1" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      container
        .querySelector('[data-testid="project-workspace-folder-choose"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(showStatusMock).toHaveBeenCalledWith(
      "Folder linked. Restart this space on this computer to start using it.",
      "success",
      8000,
      expect.objectContaining({ actionLabel: "Machine controls" }),
    );

    await act(async () => {
      container
        .querySelector('[data-testid="project-workspace-folder-reset"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(showStatusMock).toHaveBeenCalledWith(
      "Reset to the managed folder. It applies the next time this space starts on this computer.",
      "info",
      8000,
      expect.objectContaining({ actionLabel: "Machine controls" }),
    );
    expect(container.textContent).toContain("Managed folder on this computer");
  });

  it("surfaces folder conflicts from the Desktop bridge as warnings", async () => {
    window.instafyDesktop = {
      notify: vi.fn(),
      selectProjectWorkspaceFolder: vi.fn().mockResolvedValue({
        ok: false,
        path: "/home/example/Documents/full-folder",
        reason: "This folder already has files in it.",
      }),
      getProjectWorkspaceBinding: vi.fn().mockResolvedValue({
        path: null,
        defaultPath: "/home/example/.instafy/workspace/project-1",
      }),
      clearProjectWorkspaceBinding: vi.fn().mockResolvedValue({ ok: true }),
    };

    await act(async () => {
      root.render(<ProjectProviderBindingsCard projectId="project-1" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      container
        .querySelector('[data-testid="project-workspace-folder-choose"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(showStatusMock).toHaveBeenCalledWith(
      "This folder already has files in it.",
      "warning",
      6000,
    );
    expect(container.textContent).toContain("Managed folder on this computer");
    expect(container.textContent).toContain("/home/example/.instafy/workspace/project-1");
  });

  it("hides the local copy path when the workspace presence has expired", async () => {
    runtimeStateMock.localWorkspace = {
      deviceId: "device-local",
      hostname: "Taylor MacBook",
      path: "/home/example/.instafy/workspace/project-1",
      runtimeId: "runtime-local",
      status: "expired",
    };

    await act(async () => {
      root.render(<ProjectProviderBindingsCard projectId="project-1" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("No local copy connected");
    expect(container.textContent).not.toContain("Copy on Taylor MacBook");
    expect(
      container.querySelector('[data-testid="project-workspace-local-path"]'),
    ).toBeNull();
  });

  it("lists and probes this computer's serial devices in Desktop", async () => {
    delete window.__INSTAFY_RUNTIME__;
    window.instafyDesktop = {
      notify: vi.fn(),
      localHardwareHostStatus: vi.fn().mockResolvedValue({
        runtimeHostId: "desktop-host-1",
        runtimeHostLabel: "Desktop on Taylor MacBook",
        platform: "darwin",
        providerIds: ["hardware.serial"],
        supportedCapabilities: ["hardware_serial_list", "hardware_serial_probe"],
      }),
      localHardwareIoOpportunities: vi.fn().mockResolvedValue({
        providerId: "hardware.serial",
        platform: "darwin",
        opportunities: [
          {
            id: "serial:/dev/cu.usbserial-130",
            providerId: "hardware.serial",
            kind: "usb_serial_device",
            title: "USB serial device: cu.usbserial-130",
            available: true,
            resource: {
              kind: "serial_device",
              id: "/dev/cu.usbserial-130",
              path: "/dev/cu.usbserial-130",
              displayName: "cu.usbserial-130",
            },
            actions: [
              {
                id: "serial.probe",
                label: "Probe",
                status: "available",
                source: "runtime",
              },
            ],
          },
        ],
      }),
      localHardwareIoRunAction: vi.fn().mockResolvedValue({
        providerId: "hardware.serial",
        actionId: "serial.probe",
        ok: true,
        message: "Serial probe succeeded for /dev/cu.usbserial-130.",
        startedAt: "2026-05-11T12:00:00.000Z",
        finishedAt: "2026-05-11T12:00:00.010Z",
        serialProbe: {
          providerId: "hardware.serial",
          path: "/dev/cu.usbserial-130",
          exists: true,
          readable: true,
          writable: true,
          isCharacterDevice: true,
          available: true,
          error: null,
        },
        process: null,
        error: null,
      }),
    };

    await act(async () => {
      root.render(<ProjectProviderBindingsCard projectId="project-1" />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(currentMachine()).toBe("Current machine | Desktop on Taylor MacBook");
    expect(container.textContent).not.toContain("This runtime");
    expect(container.textContent).not.toContain("Check BLE status");
    expect(container.textContent).toContain("USB serial device");
    expect(container.textContent).toContain("cu.usbserial-130");
    expect(container.textContent).toContain("Now: Probe");
    expect(container.textContent).not.toContain("Check boot advertising");
    expect(container.textContent).not.toContain("Flash BLE server");
    expect(window.instafyDesktop?.localHardwareIoOpportunities).toHaveBeenCalledWith();
    expect(container.querySelector('[data-testid="project-hardware-open-desktop"]')).toBeNull();

    await act(async () => {
      container
        .querySelector('[data-testid="project-hardware-io-probe-cu.usbserial-130"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(window.instafyDesktop?.localHardwareIoRunAction).toHaveBeenCalledWith({
      actionId: "serial.probe",
      resource: {
        kind: "serial_device",
        id: "/dev/cu.usbserial-130",
        path: "/dev/cu.usbserial-130",
        displayName: "cu.usbserial-130",
      },
    });
    expect(container.textContent).toContain(
      "Serial probe succeeded for /dev/cu.usbserial-130.",
    );
    expect(container.textContent).toContain("readable: yes");

    // The probe is all there is to press: no path to fill in and no grant.
    expect(container.textContent).not.toMatch(/grant|provider|revoke/i);
    expect(container.querySelector("input")).toBeNull();
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Probe",
    ]);
  });

  it("names this computer in Desktop while the space runs on another machine", async () => {
    window.instafyDesktop = {
      notify: vi.fn(),
      localHardwareHostStatus: vi.fn().mockResolvedValue({
        runtimeHostId: "desktop-host-1",
        runtimeHostLabel: "Desktop on Office PC",
        platform: "win32",
        providerIds: ["hardware.serial"],
        supportedCapabilities: ["hardware_serial_list", "hardware_serial_probe"],
      }),
      localHardwareIoOpportunities: vi.fn().mockResolvedValue({
        providerId: "hardware.serial",
        platform: "win32",
        opportunities: [],
      }),
    };

    await act(async () => {
      root.render(<ProjectProviderBindingsCard projectId="project-1" />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // The space runs on Taylor MacBook, but the devices listed here are those
    // of the computer that Desktop runs on.
    expect(container.textContent).toContain("Copy on Taylor MacBook");
    expect(currentMachine()).toBe("Current machine | Desktop on Office PC");
    expect(container.textContent).toContain("No local devices found.");
  });
});
