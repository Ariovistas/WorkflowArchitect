import { Component, computed, input } from '@angular/core';
import type { Histogram } from './api.service';
import { minutes } from './api.service';

/** Accessible SVG histogram of durations, with the same numbers in a table for screen readers. */
@Component({
  selector: 'wa-histogram',
  template: `
    <figure style="margin:0">
      <svg class="chart" [attr.viewBox]="'0 0 ' + W + ' ' + H" role="img" [attr.aria-label]="label()">
        <line class="axis" [attr.x1]="PAD" [attr.x2]="W - 8" [attr.y1]="H - 22" [attr.y2]="H - 22" />
        @for (b of bars(); track $index) {
          <rect class="bar" [class.sim]="tone() === 'sim'" [attr.x]="b.x" [attr.y]="b.y" [attr.width]="b.w" [attr.height]="b.h" rx="2">
            <title>{{ b.title }}</title>
          </rect>
          @if (b.count) { <text [attr.x]="b.x + b.w / 2" [attr.y]="b.y - 3" text-anchor="middle">{{ b.count }}</text> }
          @if ($index % labelEvery() === 0) { <text [attr.x]="b.x" [attr.y]="H - 6">{{ b.from }}</text> }
        }
      </svg>
      <figcaption class="muted">{{ label() }}@if (data().overflow) { <span>, {{ data().overflow }} longer than the last bin</span> }</figcaption>
      <table class="sr-only">
        <caption>{{ label() }}</caption>
        <thead><tr><th>From</th><th>To</th><th>Count</th></tr></thead>
        <tbody>@for (b of bars(); track $index) { <tr><td>{{ b.from }}</td><td>{{ b.to }}</td><td>{{ b.count }}</td></tr> }</tbody>
      </table>
    </figure>
  `,
})
export class HistogramChart {
  readonly data = input.required<Histogram>();
  readonly label = input('Cycle time distribution');
  readonly tone = input<'obs' | 'sim'>('obs');
  readonly W = 520;
  readonly H = 170;
  readonly PAD = 6;
  readonly labelEvery = computed(() => Math.max(1, Math.ceil(this.data().bins.length / 6)));
  readonly bars = computed(() => {
    const bins = this.data().bins;
    const max = Math.max(1, ...bins.map((b) => b.count));
    const slot = (this.W - this.PAD - 8) / Math.max(1, bins.length);
    const plotH = this.H - 22 - 16;
    return bins.map((b, i) => {
      const h = Math.round((b.count / max) * plotH);
      return {
        x: this.PAD + i * slot + 2, w: Math.max(2, slot - 4), y: this.H - 22 - h, h, count: b.count,
        from: minutes(b.fromMs), to: minutes(b.toMs), title: `${minutes(b.fromMs)} to ${minutes(b.toMs)}: ${b.count}`,
      };
    });
  });
}
