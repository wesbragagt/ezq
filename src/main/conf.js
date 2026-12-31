import { createHash } from 'node:crypto';
import { BAND_TYPES, CHANNELS } from '../shared/eq.js';

export const nodeName = (id) => `ezq.${id}`;
export const playbackName = (id) => `ezq.${id}.playback`;
export const unitName = (id) => `ezq-sink@${id}.service`;

/** Plugin control values. Slots that are off only carry `on`, so they fade out with their old shape. */
export function controls(eq) {
  const values = { 'eq:preamp': eq.preamp, 'eq:bypass': +eq.bypass };
  for (let slot = 1; slot <= 10; slot++) {
    const band = eq.bands[slot - 1];
    values[`eq:on${slot}`] = +Boolean(band?.on);
    if (!band?.on) continue;
    values[`eq:type${slot}`] = BAND_TYPES.indexOf(band.type);
    values[`eq:freq${slot}`] = band.freq;
    values[`eq:gain${slot}`] = band.gain;
    values[`eq:q${slot}`] = band.q;
    values[`eq:channel${slot}`] = CHANNELS.indexOf(band.channel);
  }
  return values;
}

/**
 * Tells a running process apart from its conf. The node's own name cannot do that, because pw-dump prints a name
 * like 44.1 as a rounded number. The first letter keeps the hash from looking like one.
 */
export const sinkVersion = ({ name, target }) => `v${createHash('sha256').update(JSON.stringify([name, target])).digest('hex').slice(0, 16)}`;

/** The `pipewire -c` file of one sink. JSON is valid SPA-JSON, so JSON.stringify does all escaping. */
export function sinkConf(sink, plugin) {
  const audio = { 'audio.channels': 2, 'audio.position': ['FL', 'FR'] };
  const control = Object.fromEntries(
    Object.entries(controls(sink.eq)).map(([name, value]) => [name.slice('eq:'.length), value]));
  // The first line lets EZQ rebuild a sink when state.json is lost.
  return `# ezq ${JSON.stringify(sink)}\n${JSON.stringify({
    'context.properties': { 'log.level': 2 },
    'context.spa-libs': {
      'audio.convert.*': 'audioconvert/libspa-audioconvert',
      'support.*': 'support/libspa-support',
    },
    'context.modules': [
      { name: 'libpipewire-module-rt', args: {}, flags: ['ifexists', 'nofail'] },
      { name: 'libpipewire-module-protocol-native' },
      { name: 'libpipewire-module-client-node' },
      { name: 'libpipewire-module-adapter' },
      {
        name: 'libpipewire-module-filter-chain',
        args: {
          'node.description': sink.name,
          'filter.graph': {
            nodes: [{ type: 'ladspa', name: 'eq', plugin, label: 'ezq_eq', control }],
            inputs: ['eq:in_l', 'eq:in_r'],
            outputs: ['eq:out_l', 'eq:out_r'],
          },
          'capture.props': {
            ...audio,
            'node.name': nodeName(sink.id),
            'ezq.version': sinkVersion(sink),
            // WirePlumber stores the volume under this name, so it must not change with the sink's name.
            'media.name': nodeName(sink.id),
            'media.class': 'Audio/Sink',
            'priority.session': 0,
          },
          'playback.props': {
            ...audio,
            'node.name': playbackName(sink.id),
            // EasyEffects only looks at "Stream/Output/Audio". WirePlumber links the Internal class the same way.
            'media.class': 'Stream/Output/Audio/Internal',
            'target.object': sink.target,
            'node.dont-fallback': true,
            'node.linger': true,
            'node.dont-move': true,
            'node.passive': true,
            'state.restore-props': false,
          },
        },
      },
    ],
  }, null, 2)}\n`;
}

export function sinkFromConf(text) {
  const line = text.split('\n', 1)[0];
  return line.startsWith('# ezq ') ? JSON.parse(line.slice('# ezq '.length)) : null;
}

const unitArg = (text) => `"${text.replace(/[\\"]/g, '\\$&').replaceAll('%', '%%').replaceAll('$', '$$$$')}"`;

/** BindsTo stops the sink with PipeWire. WantedBy=pipewire.service brings it back with PipeWire. */
export const sinkUnit = (pipewire, confDir) => `[Unit]
Description=EZQ sink %i
After=pipewire.service pipewire-session-manager.service
BindsTo=pipewire.service
StartLimitIntervalSec=30
StartLimitBurst=5

[Service]
ExecStart=${unitArg(pipewire)} -c ${unitArg(confDir).slice(0, -1)}/%i.conf"
Restart=on-failure
RestartSec=500ms
Slice=session.slice
NoNewPrivileges=yes
LockPersonality=yes

[Install]
WantedBy=default.target pipewire.service
`;
