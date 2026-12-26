import React from 'react';
import type { ProsodyComparisonReport } from '../utils/prosodyAnalyzer';

interface PitchStressChartProps {
  report: ProsodyComparisonReport;
}

function buildSegmentedPath(
  values: Array<number | null>,
  width: number,
  height: number,
  minVal: number,
  maxVal: number,
): string {
  const n = values.length;
  if (n < 2) return '';
  const span = Math.max(0.001, maxVal - minVal);
  let d = '';
  let penDown = false;

  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (v === null || !Number.isFinite(v)) {
      penDown = false;
      continue;
    }
    const x = (i / (n - 1)) * width;
    const clamped = Math.max(minVal, Math.min(maxVal, v));
    const y = height - ((clamped - minVal) / span) * (height - 16) - 8;
    d += `${penDown ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)} `;
    penDown = true;
  }
  return d.trim();
}

export const PitchStressChart: React.FC<PitchStressChartProps> = ({ report }) => {
  const width = 560;
  const pitchHeight = 112;
  const stressHeight = 64;

  const nativePath = buildSegmentedPath(
    report.nativeContour.pitchSt,
    width,
    pitchHeight,
    -7,
    7,
  );
  const userPath = buildSegmentedPath(
    report.userContour.pitchSt,
    width,
    pitchHeight,
    -7,
    7,
  );

  const bins = report.nativeContour.stress.length;
  const barSlot = width / Math.max(1, bins);
  const barW = Math.max(3, barSlot * 0.36);

  return (
    <div className="space-y-4 pt-4 border-t border-slate-200">
      {/* Header Metrics */}
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold text-slate-950">
            Phân tích ngữ điệu & trọng âm (so với bản gốc)
          </h3>
          <p className="text-xs text-slate-500 tabular-nums">
            Nhịp điệu chung{' '}
            <span className="font-mono font-semibold text-slate-900">
              {report.overallScore}%
            </span>{' '}
            · Cao độ{' '}
            <span className="font-mono font-semibold text-sky-700">
              {report.pitchScore}%
            </span>{' '}
            · Trọng âm{' '}
            <span className="font-mono font-semibold text-amber-700">
              {report.stressScore}%
            </span>
          </p>
        </div>

        <div className="flex items-center gap-4 text-[11px] font-medium text-slate-600">
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span className="w-3 h-0.5 bg-sky-600 rounded-full" aria-hidden="true" />
            Bản gốc (Native)
          </span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span className="w-3 h-0.5 bg-amber-600 rounded-full" aria-hidden="true" />
            Giọng của bạn
          </span>
        </div>
      </div>

      {/* Pitch Contour Track */}
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[11px] text-slate-500">
          <span>Đường cao độ giọng (Pitch · bán cung chuẩn hóa)</span>
          <span className="font-mono tabular-nums">
            Biên độ: gốc {report.nativeRangeSt} st · bạn {report.userRangeSt} st
          </span>
        </div>
        <div className="bg-slate-50 border border-slate-200 rounded-lg px-2 py-1.5 overflow-hidden">
          <svg
            viewBox={`0 0 ${width} ${pitchHeight}`}
            className="w-full h-24 sm:h-28"
            role="img"
            aria-label="Biểu đồ so sánh cao độ giọng đọc giữa bản gốc và giọng của bạn"
          >
            {/* Midline & +/- 4 st horizontal guides */}
            <line
              x1={0}
              y1={pitchHeight * 0.25}
              x2={width}
              y2={pitchHeight * 0.25}
              stroke="#e2e8f0"
              strokeDasharray="3 4"
            />
            <line
              x1={0}
              y1={pitchHeight * 0.5}
              x2={width}
              y2={pitchHeight * 0.5}
              stroke="#cbd5e1"
              strokeWidth={1}
            />
            <line
              x1={0}
              y1={pitchHeight * 0.75}
              x2={width}
              y2={pitchHeight * 0.75}
              stroke="#e2e8f0"
              strokeDasharray="3 4"
            />
            {nativePath && (
              <path
                d={nativePath}
                fill="none"
                stroke="#0284c7"
                strokeWidth={2.4}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
            {userPath && (
              <path
                d={userPath}
                fill="none"
                stroke="#d97706"
                strokeWidth={2.2}
                strokeDasharray="5 3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
          </svg>
        </div>
      </div>

      {/* Stress & Energy Envelope Track */}
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[11px] text-slate-500">
          <span>Nhịp nhấn trọng âm & độ mạnh âm tiết (Stress energy)</span>
          <span>Cột cao = từ nhấn mạnh</span>
        </div>
        <div className="bg-slate-50 border border-slate-200 rounded-lg px-2 py-1.5 overflow-hidden">
          <svg
            viewBox={`0 0 ${width} ${stressHeight}`}
            className="w-full h-14 sm:h-16"
            role="img"
            aria-label="Biểu đồ so sánh nhịp nhấn trọng âm giữa bản gốc và giọng của bạn"
          >
            {report.nativeContour.stress.map((nv, i) => {
              const uv = report.userContour.stress[i] ?? 0;
              const xBase = i * barSlot;
              const nh = Math.max(2, nv * (stressHeight - 6));
              const uh = Math.max(2, uv * (stressHeight - 6));
              return (
                <g key={i}>
                  <rect
                    x={xBase + 1}
                    y={stressHeight - nh}
                    width={barW}
                    height={nh}
                    rx={1.5}
                    fill="#0284c7"
                    opacity={0.78}
                  />
                  <rect
                    x={xBase + 1 + barW + 1}
                    y={stressHeight - uh}
                    width={barW}
                    height={uh}
                    rx={1.5}
                    fill="#d97706"
                    opacity={0.85}
                  />
                </g>
              );
            })}
          </svg>
        </div>
      </div>

      {/* Concrete Vietnamese Prosody Feedback */}
      <div className="space-y-1">
        {report.feedbackVi.map((tip, idx) => (
          <p key={idx} className="text-xs text-slate-700 leading-relaxed">
            • {tip}
          </p>
        ))}
      </div>
    </div>
  );
};
