import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SysGraphEngine } from '../src/workspace/engine.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFiles(rootDir: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(rootDir, relPath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    if (typeof content === 'string') {
      await fs.writeFile(fullPath, content, 'utf8');
    } else {
      await fs.writeFile(fullPath, content);
    }
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('C++, CMake topology, pure-virtual interface DI, UDP/wire-struct streams & static resources', () => {
  it('extracts CMake libraries/executables, generator-expression sources, pure-virtual DI, codec/UDP wire streams, header-impl blast radius, and referenced static resources', async () => {
    const repoDir = await makeTempDir('sysgraph-cpp-cmake-');

    // Include a >1.6MB binary asset to ensure metadata-only scanning links large static resources without dropping or UTF-8 decoding
    const largeGlbBuffer = Buffer.alloc(1_600_000, 0x42);

    await writeFiles(repoDir, {
      'CMakeLists.txt': `
        cmake_minimum_required(VERSION 3.24)
        project(drone_rt LANGUAGES CXX)

        add_library(drone_interfaces INTERFACE)
        target_include_directories(drone_interfaces INTERFACE
          $<BUILD_INTERFACE:\${CMAKE_CURRENT_SOURCE_DIR}/include>
          $<INSTALL_INTERFACE:include>
        )

        add_subdirectory(core/wire_codec)
        add_subdirectory(core/renderer)
        add_subdirectory(providers/mesh_occ)
        add_subdirectory(air/sender)
        add_subdirectory(ground/receiver)
        add_subdirectory(apps/ground_runner)
        add_subdirectory(tests)
      `,
      'include/drone/pose_packet.hpp': `
        #pragma once
        #include <cstdint>
        namespace drone {
        struct PosePacket {
          std::uint64_t seq = 0;
          float x = 0.0f;
          float y = 0.0f;
          float z = 0.0f;
        };
        }
      `,
      'include/drone/occlusion_port.hpp': `
        #pragma once
        #include <string>
        namespace drone {
        class IOcclusionPort {
         public:
          virtual ~IOcclusionPort() = default;
          virtual bool load_mesh(const std::string& path) = 0;
        };
        }
      `,
      'core/wire_codec/CMakeLists.txt': `
        add_library(drone_wire_codec wire_codec.cpp)
        target_include_directories(drone_wire_codec PUBLIC \${CMAKE_CURRENT_SOURCE_DIR})
        target_link_libraries(drone_wire_codec PUBLIC drone_interfaces)
      `,
      'core/wire_codec/wire_codec.hpp': `
        #pragma once
        #include <cstdint>
        #include <optional>
        #include <span>
        #include <vector>
        #include "drone/pose_packet.hpp"

        namespace drone {
        std::vector<std::uint8_t> pack_pose_packet(const PosePacket& pkt);
        std::optional<PosePacket> unpack_pose_packet(std::span<const std::uint8_t> raw);
        }
      `,
      'core/wire_codec/wire_codec.cpp': `
        #include "wire_codec.hpp"
        #include <cstring>

        namespace drone {
        std::vector<std::uint8_t> pack_pose_packet(const PosePacket& pkt) {
          std::vector<std::uint8_t> out(sizeof(PosePacket));
          std::memcpy(out.data(), &pkt, sizeof(PosePacket));
          return out;
        }
        std::optional<PosePacket> unpack_pose_packet(std::span<const std::uint8_t> raw) {
          if (raw.size() < sizeof(PosePacket)) return std::nullopt;
          PosePacket p{};
          std::memcpy(&p, raw.data(), sizeof(PosePacket));
          return p;
        }
        }
      `,
      'core/renderer/CMakeLists.txt': `
        add_library(drone_renderer
          renderer_engine.cpp
          $<$<BOOL:\${ENABLE_VK}>:vk_pipeline.cpp>
        )
        target_include_directories(drone_renderer PUBLIC \${CMAKE_CURRENT_SOURCE_DIR})
        target_link_libraries(drone_renderer PUBLIC drone_interfaces)

        set(RENDER_SHADERS
          shaders/composite.vert
          shaders/composite.frag
        )
        set(SPV_OUTS "")
        foreach(SH \${RENDER_SHADERS})
          get_filename_component(SH_NAME \${SH} NAME)
          set(SH_SRC "\${CMAKE_CURRENT_SOURCE_DIR}/\${SH}")
          set(SH_SPV "\${CMAKE_CURRENT_BINARY_DIR}/\${SH_NAME}.spv")
          add_custom_command(OUTPUT \${SH_SPV} COMMAND glslc \${SH_SRC} -o \${SH_SPV} DEPENDS \${SH_SRC})
          list(APPEND SPV_OUTS \${SH_SPV})
        endforeach()
        add_custom_target(drone_shaders ALL DEPENDS \${SPV_OUTS})
        add_dependencies(drone_renderer drone_shaders)
      `,
      'core/renderer/shaders/composite.vert': `#version 450\nvoid main() {}\n`,
      'core/renderer/shaders/composite.frag': `#version 450\nvoid main() {}\n`,
      'core/renderer/renderer_engine.hpp': `
        #pragma once
        #include "drone/occlusion_port.hpp"
        #include "drone/pose_packet.hpp"

        namespace drone {
        class RendererEngine {
         public:
          void set_occlusion(IOcclusionPort* port) { occ_ = port; }
          void render(const PosePacket& pkt);
         private:
          IOcclusionPort* occ_ = nullptr;
        };
        }
      `,
      'core/renderer/renderer_engine.cpp': `
        #include "renderer_engine.hpp"
        namespace drone {
        void RendererEngine::render(const PosePacket&) {}
        }
      `,
      'core/renderer/vk_pipeline.cpp': `
        #include <string>
        #include "renderer_engine.hpp"
        namespace drone {
        bool init_vk_shaders(const std::string& dir) {
          auto vs = dir + "/composite.vert.spv";
          auto fs = dir + "/composite.frag.spv";
          return !vs.empty() && !fs.empty();
        }
        }
      `,
      'providers/mesh_occ/CMakeLists.txt': `
        add_library(drone_mesh_occ static_mesh_occ.cpp)
        target_include_directories(drone_mesh_occ PUBLIC \${CMAKE_CURRENT_SOURCE_DIR})
        target_link_libraries(drone_mesh_occ PUBLIC drone_interfaces)
      `,
      'providers/mesh_occ/static_mesh_occ.hpp': `
        #pragma once
        #include "drone/occlusion_port.hpp"
        namespace drone {
        class StaticMeshOcclusion final : public IOcclusionPort {
         public:
          bool load_mesh(const std::string& path) override;
        };
        }
      `,
      'providers/mesh_occ/static_mesh_occ.cpp': `
        #include "static_mesh_occ.hpp"
        namespace drone {
        bool StaticMeshOcclusion::load_mesh(const std::string&) {
          const char* default_arena = "assets/arena_terrain.glb";
          return default_arena != nullptr;
        }
        }
      `,
      'assets/arena_terrain.glb': largeGlbBuffer,
      'assets/ca-bundle.pem': '-----BEGIN CERTIFICATE-----\nMIIB...\n-----END CERTIFICATE-----\n',
      'assets/unreferenced_marketing_banner.jpg': Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      'air/sender/CMakeLists.txt': `
        add_library(drone_air_sender telemetry_sender.cpp)
        target_include_directories(drone_air_sender PUBLIC \${CMAKE_CURRENT_SOURCE_DIR})
        target_link_libraries(drone_air_sender PUBLIC drone_interfaces drone_wire_codec)
      `,
      'air/sender/telemetry_sender.hpp': `
        #pragma once
        #include "drone/pose_packet.hpp"
        namespace drone {
        class TelemetrySender {
         public:
          bool send_pose(const PosePacket& pkt);
        };
        }
      `,
      'air/sender/telemetry_sender.cpp': `
        #include "telemetry_sender.hpp"
        #include <sys/socket.h>
        #include "wire_codec.hpp"
        namespace drone {
        bool TelemetrySender::send_pose(const PosePacket& pkt) {
          int fd = ::socket(AF_INET, SOCK_DGRAM, 0);
          auto bytes = pack_pose_packet(pkt);
          const char* cert = "assets/ca-bundle.pem";
          (void)cert;
          return ::sendto(fd, bytes.data(), bytes.size(), 0, nullptr, 0) >= 0;
        }
        }
      `,
      'ground/receiver/CMakeLists.txt': `
        add_library(drone_ground_receiver telemetry_receiver.cpp)
        target_include_directories(drone_ground_receiver PUBLIC \${CMAKE_CURRENT_SOURCE_DIR})
        target_link_libraries(drone_ground_receiver PUBLIC drone_interfaces drone_wire_codec)
      `,
      'ground/receiver/telemetry_receiver.hpp': `
        #pragma once
        #include <optional>
        #include "drone/pose_packet.hpp"
        namespace drone {
        class TelemetryReceiver {
         public:
          std::optional<PosePacket> poll_pose();
        };
        }
      `,
      'ground/receiver/telemetry_receiver.cpp': `
        #include "telemetry_receiver.hpp"
        #include <sys/socket.h>
        #include "wire_codec.hpp"
        namespace drone {
        std::optional<PosePacket> TelemetryReceiver::poll_pose() {
          int fd = ::socket(AF_INET, SOCK_DGRAM, 0);
          std::uint8_t buf[256];
          ssize_t n = ::recvfrom(fd, buf, sizeof(buf), 0, nullptr, nullptr);
          if (n <= 0) return std::nullopt;
          return unpack_pose_packet({buf, static_cast<std::size_t>(n)});
        }
        }
      `,
      'apps/ground_runner/CMakeLists.txt': `
        add_executable(drone_ground_runner main.cpp)
        target_link_libraries(drone_ground_runner PRIVATE
          drone_interfaces
          drone_renderer
          drone_mesh_occ
          drone_ground_receiver
        )
      `,
      'apps/ground_runner/main.cpp': `
        #include "renderer_engine.hpp"
        #include "static_mesh_occ.hpp"
        #include "telemetry_receiver.hpp"

        int main() {
          drone::StaticMeshOcclusion occ;
          drone::RendererEngine engine;
          engine.set_occlusion(&occ);
          drone::TelemetryReceiver rx;
          if (auto p = rx.poll_pose()) {
            engine.render(*p);
          }
          return 0;
        }
      `,
      'tests/CMakeLists.txt': `
        add_executable(test_wire_codec test_wire_codec.cpp)
        target_link_libraries(test_wire_codec PRIVATE drone_wire_codec)
      `,
      'tests/test_wire_codec.cpp': `int main() { return 0; }`,
    });

    const engine = new SysGraphEngine({
      rootPaths: [repoDir],
      initialDiffMode: 'off',
    });
    const graph = await engine.rebuild();

    // 1. Tier 1 Services: `drone_ground_runner` executable + shared libraries service (unit test binary excluded)
    const services = graph.nodes.filter((n) => n.kind === 'service');
    expect(services.some((s) => s.label === 'drone_ground_runner' && s.subkind === 'native-executable')).toBe(true);
    expect(services.some((s) => s.label.includes('drone_rt'))).toBe(true);
    expect(services.some((s) => s.label === 'test_wire_codec')).toBe(false);

    // 2. Tier 2 CMake Library & Interface Modules
    const groups = graph.nodes.filter((n) => n.kind === 'group');
    const groupLabels = groups.map((g) => g.label);
    expect(groupLabels).toContain('drone_interfaces');
    expect(groupLabels).toContain('drone_wire_codec');
    expect(groupLabels).toContain('drone_renderer');
    expect(groupLabels).toContain('drone_mesh_occ');
    expect(groupLabels).toContain('drone_air_sender');
    expect(groupLabels).toContain('drone_ground_receiver');

    // Conditional generator-expression source `vk_pipeline.cpp` is parsed and placed inside `drone_renderer`
    const vkPipeNode = graph.nodes.find((n) => n.label === 'vk_pipeline.cpp');
    const rendererGroup = groups.find((g) => g.label === 'drone_renderer');
    expect(vkPipeNode).toBeDefined();
    expect(vkPipeNode?.parentId).toBe(rendererGroup?.id);

    // `include/drone/*.hpp` headers are placed inside `drone_interfaces`
    const occPortNode = graph.nodes.find((n) => n.label === 'occlusion_port.hpp');
    const interfacesGroup = groups.find((g) => g.label === 'drone_interfaces');
    expect(occPortNode?.parentId).toBe(interfacesGroup?.id);

    // 3. Pure-Virtual Interface DI: `RendererEngine` -> `StaticMeshOcclusion` (`DI: IOcclusionPort`)
    const rendererHdr = graph.nodes.find((n) => n.label === 'renderer_engine.hpp');
    const meshOccHdr = graph.nodes.find((n) => n.label === 'static_mesh_occ.hpp');
    const diEdge = graph.edges.find(
      (e) => !e.lifted && e.kind === 'injects' && e.from === rendererHdr?.id && e.to === meshOccHdr?.id,
    );
    expect(diEdge).toBeDefined();
    expect(diEdge?.label).toBe('DI: IOcclusionPort');
    expect(rendererHdr?.tags).toContain('di-consumer');
    expect(meshOccHdr?.tags).toContain('di-provider');

    // Lifted Tier 2 DI edge: `drone_renderer` -> `drone_mesh_occ`
    const meshOccGroup = groups.find((g) => g.label === 'drone_mesh_occ');
    expect(
      graph.edges.some(
        (e) =>
          e.lifted &&
          e.kind === 'injects' &&
          e.from === rendererGroup?.id &&
          e.to === meshOccGroup?.id,
      ),
    ).toBe(true);

    // 4. UDP + Shared Wire-Struct (`PosePacket`) Producer -> Consumer Edge (`telemetry_sender.cpp` -> `telemetry_receiver.cpp`)
    const senderCpp = graph.nodes.find((n) => n.label === 'telemetry_sender.cpp');
    const receiverCpp = graph.nodes.find((n) => n.label === 'telemetry_receiver.cpp');
    const wireEdge = graph.edges.find(
      (e) => !e.lifted && e.kind === 'routes_to' && e.from === senderCpp?.id && e.to === receiverCpp?.id,
    );
    expect(wireEdge).toBeDefined();
    expect(wireEdge?.label).toBe('UDP wire: PosePacket');

    // Lifted Tier 2 wire edge: `drone_air_sender` -> `drone_ground_receiver`
    const senderGroup = groups.find((g) => g.label === 'drone_air_sender');
    const receiverGroup = groups.find((g) => g.label === 'drone_ground_receiver');
    expect(
      graph.edges.some(
        (e) =>
          e.lifted &&
          e.kind === 'routes_to' &&
          e.from === senderGroup?.id &&
          e.to === receiverGroup?.id,
      ),
    ).toBe(true);

    // 5. Header <-> Implementation pairing enables upstream blast radius on `.cpp` implementation files
    const wireCodecCpp = graph.nodes.find((n) => n.label === 'wire_codec.cpp');
    expect(wireCodecCpp).toBeDefined();
    const blast = await engine.getBlastRadius(wireCodecCpp!.id, 2);
    const upstreamIds = new Set(blast?.upstreamDependents.map((u) => u.nodeId) ?? []);
    expect(upstreamIds.has(senderCpp!.id)).toBe(true);
    expect(upstreamIds.has(receiverCpp!.id)).toBe(true);

    // 6. Unified Reference-Driven Static Resources (`.vert`, `.frag`, `.pem`, and >1.5MB `.glb` materialized; unreferenced `.jpg` omitted!)
    const vertRes = graph.nodes.find((n) => n.label === 'composite.vert');
    const fragRes = graph.nodes.find((n) => n.label === 'composite.frag');
    const pemRes = graph.nodes.find((n) => n.label === 'ca-bundle.pem');
    const glbRes = graph.nodes.find((n) => n.label === 'arena_terrain.glb');
    const unrefJpg = graph.nodes.find((n) => n.label === 'unreferenced_marketing_banner.jpg');

    expect(vertRes?.subkind).toBe('static-resource');
    expect(vertRes?.tags).toContain('shader');
    expect(fragRes?.subkind).toBe('static-resource');
    expect(pemRes?.subkind).toBe('static-resource');
    expect(pemRes?.tags).toContain('certificate');
    expect(glbRes?.subkind).toBe('static-resource');
    expect(glbRes?.tags).toContain('3d-asset');
    expect(unrefJpg).toBeUndefined();

    // Verify `vk_pipeline.cpp` (`"/composite.vert.spv"`) links directly to `composite.vert`
    expect(
      graph.edges.some((e) => !e.lifted && e.kind === 'imports' && e.from === vkPipeNode?.id && e.to === vertRes?.id),
    ).toBe(true);
    expect(
      graph.edges.some((e) => !e.lifted && e.kind === 'imports' && e.from === senderCpp?.id && e.to === pemRes?.id),
    ).toBe(true);
  });

  it('records scannedFiles count when a non-empty folder has no supported language or manifest files', async () => {
    const repoDir = await makeTempDir('sysgraph-unsupported-stack-');
    await writeFiles(repoDir, {
      'README.md': '# Prototype Fortran Solver\n',
      'src/solver.f90': 'program solver\nend program solver\n',
      'src/grid.f90': 'module grid\nend module grid\n',
    });

    const engine = new SysGraphEngine({
      rootPaths: [repoDir],
      initialDiffMode: 'off',
    });
    const graph = await engine.rebuild();

    expect(graph.stats.totalNodes).toBe(0);
    expect(graph.stats.scannedFiles).toBe(3);
  });
});
