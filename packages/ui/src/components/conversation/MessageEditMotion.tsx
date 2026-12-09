import React from 'react';
import { prefersReducedMotion } from '@/hooks/usePrefersReducedMotion';
import { SpringDriver, tokenSpring } from '@/lib/motion/spring';

type Props = { editing: boolean; children: React.ReactNode };

/** Measure the row on both sides of the DOM update so the timeline sees its height glide. */
export class MessageEditMotion extends React.Component<Props> {
  private frame = React.createRef<HTMLDivElement>();
  private content = React.createRef<HTMLDivElement>();
  private observer?: ResizeObserver;
  private glide = new SpringDriver({
    spring: tokenSpring('glide'),
    restSpeed: 12,
    onUpdate: height => { if (this.frame.current) this.frame.current.style.height = `${height}px`; },
    onRest: () => this.release(),
  });

  getSnapshotBeforeUpdate(previous: Props): number | null {
    if (previous.editing === this.props.editing || !this.frame.current) return null;
    return this.frame.current.getBoundingClientRect().height;
  }

  componentDidUpdate(_previous: Props, _state: unknown, from: number | null) {
    const frame = this.frame.current;
    const content = this.content.current;
    if (from === null || !frame || !content) return;
    if (prefersReducedMotion()) { this.release(); return; }
    const height = () => content.getBoundingClientRect().height;
    if (!this.glide.active) this.glide.jump(from);
    frame.style.overflow = 'clip';
    this.glide.to(height());
    if (!this.observer) {
      this.observer = new ResizeObserver(() => this.glide.to(height()));
      this.observer.observe(content);
    }
  }

  private release() {
    this.glide.stop();
    this.observer?.disconnect();
    this.observer = undefined;
    const frame = this.frame.current;
    if (frame) { frame.style.height = ''; frame.style.overflow = ''; }
  }

  componentWillUnmount() { this.release(); }

  render() {
    return <div ref={this.frame}><div ref={this.content} className="flow-root">{this.props.children}</div></div>;
  }
}
