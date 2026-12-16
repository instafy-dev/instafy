import { IconButton, type IconButtonProps } from "../components/Button";

// Match the map viewer's 44px floating controls, including for mouse users.
export function ModelViewButton({ label, ...props }: IconButtonProps & { label: string }) {
  return <IconButton variant="outline" radius="full" size="lg" elevation="none" aria-label={label} title={label}
    className="relative min-h-11 min-w-11 shadow-[0_8px_20px_-8px_rgba(15,23,42,0.3)] [&>svg]:size-[22px] [&>svg]:stroke-[1.8]" {...props} />;
}
