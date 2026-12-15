import { forwardRef, type SelectHTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export type SelectSize = "default" | "sm";

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "size"> {
  size?: SelectSize;
  htmlSize?: number;
}

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { className, size = "default", htmlSize, ...props },
  ref,
) {
  return (
    <select
      {...props}
      ref={ref}
      size={htmlSize}
      className={cn("ui-select", className)}
      data-size={size}
    />
  );
});