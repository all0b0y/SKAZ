type IconProps = {name: string; className?: string; size?: number};

export function Icon({name, className = '', size}: IconProps) {
  return <svg className={('i ' + className).trim()} style={size ? {width:size,height:size} : undefined}
    aria-hidden="true"><use href={'#i-' + name}/></svg>;
}
