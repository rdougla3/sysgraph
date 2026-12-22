import { GraphEdgeSchema, GraphNodeSchema, type GraphEdge, type GraphNode } from '@sysgraph/schema';
import type {
  FileWireDescriptor,
  SocketTransportProtocol,
  SocketWrapperDecl,
  WireCodecDecl,
} from '../types.js';

interface IndexedCodec {
  desc: FileWireDescriptor;
  codec: WireCodecDecl;
  reachableHeaderAndImplIds: Set<string>;
}

interface IndexedSocketWrapper {
  desc: FileWireDescriptor;
  wrapper: SocketWrapperDecl;
  reachableHeaderAndImplIds: Set<string>;
}

/**
 * Links non-HTTP binary wire-protocol & POSIX/Asio socket producers to consumers:
 * 1. Codec-mediated shared wire structs: callers of `T`'s byte serializer -> callers of `T`'s byte deserializer.
 * 2. Direct socket struct I/O: files writing `struct T` into `sendto`/`send` -> files reading `struct T` from `recvfrom`/`recv`.
 * 3. Paired socket transport wrappers: callers of `Transport::send*` -> callers of `Transport::recv*`.
 */
export function linkWireAndSocketTransports(params: {
  descriptors: ReadonlyArray<FileWireDescriptor>;
  nodes: Map<string, GraphNode>;
  edges: Map<string, GraphEdge>;
}): void {
  const { descriptors, nodes, edges } = params;
  if (descriptors.length === 0) return;

  // Map each file to the set of headers it includes (so `.cpp` implementations share reachability with their `.hpp` headers)
  const descByFileId = new Map<string, FileWireDescriptor>();
  for (const d of descriptors) {
    if (nodes.has(d.fileNodeId)) {
      descByFileId.set(d.fileNodeId, d);
    }
  }

  const buildReachableAnchorIds = (owner: FileWireDescriptor): Set<string> => {
    const anchors = new Set<string>([owner.fileNodeId]);
    for (const impId of owner.resolvedImportFileIds) {
      const impDesc = descByFileId.get(impId);
      // Include headers in the same module (e.g. `udp_link_emulator.hpp` included by `udp_link_emulator.cpp`)
      if (impDesc && impDesc.groupNodeId === owner.groupNodeId && impDesc.isHeader) {
        anchors.add(impId);
      }
    }
    return anchors;
  };

  const canCallerReachAnchor = (
    caller: FileWireDescriptor,
    owner: FileWireDescriptor,
    anchors: ReadonlySet<string>,
  ): boolean => {
    if (caller.groupNodeId === owner.groupNodeId) return true;
    for (const imp of caller.resolvedImportFileIds) {
      if (anchors.has(imp)) return true;
    }
    return false;
  };

  // Index socket protocols per module/group and per file (including calling a socket wrapper)
  const groupSocketProtocol = new Map<string, SocketTransportProtocol>();
  for (const d of descriptors) {
    if (d.socketProtocols.length > 0) {
      groupSocketProtocol.set(d.groupNodeId, d.socketProtocols[0]!);
    }
  }

  const socketWrappers: IndexedSocketWrapper[] = [];
  for (const d of descriptors) {
    if (d.declaredSocketWrappers.length === 0) continue;
    const anchors = buildReachableAnchorIds(d);
    for (const w of d.declaredSocketWrappers) {
      socketWrappers.push({ desc: d, wrapper: w, reachableHeaderAndImplIds: anchors });
    }
  }

  const fileSocketProtocol = new Map<string, SocketTransportProtocol>();
  for (const d of descriptors) {
    if (d.socketProtocols.length > 0) {
      fileSocketProtocol.set(d.fileNodeId, d.socketProtocols[0]!);
      continue;
    }
    const fromGroup = groupSocketProtocol.get(d.groupNodeId);
    if (fromGroup) {
      fileSocketProtocol.set(d.fileNodeId, fromGroup);
      continue;
    }
    for (const sw of socketWrappers) {
      if (
        d.calledFunctions.includes(sw.wrapper.functionName) &&
        canCallerReachAnchor(d, sw.desc, sw.reachableHeaderAndImplIds)
      ) {
        fileSocketProtocol.set(d.fileNodeId, sw.wrapper.protocol);
        break;
      }
    }
  }

  const wireLinksByPair = new Map<
    string,
    { fromFileId: string; toFileId: string; labels: Set<string>; wireTypes: Set<string> }
  >();
  const wireProducerTypesByFile = new Map<string, Set<string>>();
  const wireConsumerTypesByFile = new Map<string, Set<string>>();

  const addWireLink = (
    fromFileId: string,
    toFileId: string,
    label: string,
    wireType?: string,
  ) => {
    if (fromFileId === toFileId) return;
    if (!nodes.has(fromFileId) || !nodes.has(toFileId)) return;
    const key = `${fromFileId}->${toFileId}`;
    let entry = wireLinksByPair.get(key);
    if (!entry) {
      entry = {
        fromFileId,
        toFileId,
        labels: new Set<string>(),
        wireTypes: new Set<string>(),
      };
      wireLinksByPair.set(key, entry);
    }
    entry.labels.add(label);
    if (wireType) {
      entry.wireTypes.add(wireType);
      const pSet = wireProducerTypesByFile.get(fromFileId) ?? new Set<string>();
      pSet.add(wireType);
      wireProducerTypesByFile.set(fromFileId, pSet);

      const cSet = wireConsumerTypesByFile.get(toFileId) ?? new Set<string>();
      cSet.add(wireType);
      wireConsumerTypesByFile.set(toFileId, cSet);
    }
  };

  // =========================================================================
  // 1. Codec-Mediated Shared Wire-Struct Producer -> Consumer Linking
  // =========================================================================
  const serializersByWireType = new Map<string, IndexedCodec[]>();
  const deserializersByWireType = new Map<string, IndexedCodec[]>();

  for (const d of descriptors) {
    if (d.declaredCodecs.length === 0) continue;
    const anchors = buildReachableAnchorIds(d);
    for (const codec of d.declaredCodecs) {
      const targetMap =
        codec.direction === 'serialize' ? serializersByWireType : deserializersByWireType;
      const list = targetMap.get(codec.wireType) ?? [];
      list.push({ desc: d, codec, reachableHeaderAndImplIds: anchors });
      targetMap.set(codec.wireType, list);
    }
  }

  for (const [wireType, serializers] of serializersByWireType.entries()) {
    const deserializers = deserializersByWireType.get(wireType);
    if (!deserializers || deserializers.length === 0) continue;

    const codecGroupIds = new Set<string>([
      ...serializers.map((s) => s.desc.groupNodeId),
      ...deserializers.map((d) => d.desc.groupNodeId),
    ]);

    const producers: FileWireDescriptor[] = [];
    const consumers: FileWireDescriptor[] = [];

    for (const candidate of descriptors) {
      if (candidate.isHeader || candidate.calledFunctions.length === 0) continue;
      // Exclude the codec library's own internal implementation files
      if (codecGroupIds.has(candidate.groupNodeId)) continue;

      const callsSerializer = serializers.some(
        (s) =>
          candidate.calledFunctions.includes(s.codec.functionName) &&
          canCallerReachAnchor(candidate, s.desc, s.reachableHeaderAndImplIds),
      );
      if (callsSerializer) {
        producers.push(candidate);
      }

      const callsDeserializer = deserializers.some(
        (ds) =>
          candidate.calledFunctions.includes(ds.codec.functionName) &&
          canCallerReachAnchor(candidate, ds.desc, ds.reachableHeaderAndImplIds),
      );
      if (callsDeserializer) {
        consumers.push(candidate);
      }
    }

    for (const prod of producers) {
      for (const cons of consumers) {
        if (prod.fileNodeId === cons.fileNodeId) continue;
        const proto =
          fileSocketProtocol.get(cons.fileNodeId) ??
          fileSocketProtocol.get(prod.fileNodeId);
        const label = proto ? `${proto} wire: ${wireType}` : `wire: ${wireType}`;
        addWireLink(prod.fileNodeId, cons.fileNodeId, label, wireType);
      }
    }
  }

  // =========================================================================
  // 2. Direct Socket + Shared Wire-Struct `memcpy` TX -> RX Linking
  // =========================================================================
  const directTxByType = new Map<string, FileWireDescriptor[]>();
  const directRxByType = new Map<string, FileWireDescriptor[]>();

  for (const d of descriptors) {
    for (const wt of d.directSocketTxTypes) {
      const list = directTxByType.get(wt) ?? [];
      list.push(d);
      directTxByType.set(wt, list);
    }
    for (const wt of d.directSocketRxTypes) {
      const list = directRxByType.get(wt) ?? [];
      list.push(d);
      directRxByType.set(wt, list);
    }
  }

  for (const [wireType, txFiles] of directTxByType.entries()) {
    const rxFiles = directRxByType.get(wireType) ?? [];
    for (const tx of txFiles) {
      for (const rx of rxFiles) {
        if (tx.fileNodeId === rx.fileNodeId) continue;
        const proto =
          tx.socketProtocols[0] ?? rx.socketProtocols[0] ?? 'SOCKET';
        addWireLink(tx.fileNodeId, rx.fileNodeId, `${proto}: ${wireType}`, wireType);
      }
    }
  }

  // =========================================================================
  // 3. Paired Socket Transport Wrapper Callers (TX caller -> RX caller)
  // =========================================================================
  const txWrappers = socketWrappers.filter((w) => w.wrapper.direction === 'tx');
  const rxWrappers = socketWrappers.filter((w) => w.wrapper.direction === 'rx');

  for (const txW of txWrappers) {
    const matchingRxWrappers = rxWrappers.filter(
      (rxW) =>
        rxW.desc.fileNodeId === txW.desc.fileNodeId &&
        rxW.wrapper.ownerType === txW.wrapper.ownerType,
    );
    if (matchingRxWrappers.length === 0) continue;

    const txCallers = descriptors.filter(
      (d) =>
        !d.isHeader &&
        d.fileNodeId !== txW.desc.fileNodeId &&
        d.calledFunctions.includes(txW.wrapper.functionName) &&
        canCallerReachAnchor(d, txW.desc, txW.reachableHeaderAndImplIds),
    );
    const rxCallers = descriptors.filter(
      (d) =>
        !d.isHeader &&
        d.fileNodeId !== txW.desc.fileNodeId &&
        matchingRxWrappers.some(
          (rxW) =>
            d.calledFunctions.includes(rxW.wrapper.functionName) &&
            canCallerReachAnchor(d, rxW.desc, rxW.reachableHeaderAndImplIds),
        ),
    );

    for (const txC of txCallers) {
      for (const rxC of rxCallers) {
        if (txC.fileNodeId === rxC.fileNodeId) continue;
        const pairKey = `${txC.fileNodeId}->${rxC.fileNodeId}`;
        if (wireLinksByPair.has(pairKey)) continue;
        const wireHint = txW.wrapper.directWireTypes[0];
        const label = wireHint
          ? `${txW.wrapper.protocol}: ${wireHint}`
          : `${txW.wrapper.protocol} socket`;
        addWireLink(txC.fileNodeId, rxC.fileNodeId, label, wireHint);
      }
    }
  }

  // Enrich wire producer/consumer file nodes with tags & metadata
  const touchedFiles = new Set<string>([
    ...wireProducerTypesByFile.keys(),
    ...wireConsumerTypesByFile.keys(),
  ]);
  for (const fileId of touchedFiles) {
    const existing = nodes.get(fileId);
    if (!existing) continue;
    const produced = Array.from(wireProducerTypesByFile.get(fileId) ?? []);
    const consumed = Array.from(wireConsumerTypesByFile.get(fileId) ?? []);
    const nextTags = new Set(existing.tags);
    const extraMeta: Record<string, unknown> = {};
    if (produced.length > 0) {
      nextTags.add('wire-producer');
      extraMeta.wireProducedTypes = produced;
    }
    if (consumed.length > 0) {
      nextTags.add('wire-consumer');
      extraMeta.wireConsumedTypes = consumed;
    }
    nodes.set(
      fileId,
      GraphNodeSchema.parse({
        ...existing,
        tags: Array.from(nextTags),
        metadata: {
          ...existing.metadata,
          ...extraMeta,
        },
      }),
    );
  }

  // Emit `kind: 'routes_to'` edges
  for (const pair of wireLinksByPair.values()) {
    const labelArr = Array.from(pair.labels).sort();
    const label =
      labelArr.length === 1
        ? labelArr[0]!
        : `${labelArr.length} wire streams (${labelArr[0]})`;
    const id = `edge:${pair.fromFileId}->${pair.toFileId}:routes_to`;
    if (!edges.has(id)) {
      edges.set(
        id,
        GraphEdgeSchema.parse({
          id,
          from: pair.fromFileId,
          to: pair.toFileId,
          kind: 'routes_to',
          label,
          weight: labelArr.length,
          metadata: {
            streams: labelArr,
            wireTypes:
              pair.wireTypes.size > 0 ? Array.from(pair.wireTypes) : undefined,
          },
        }),
      );
    }
  }
}
