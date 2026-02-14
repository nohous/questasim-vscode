class Packet;
  int id;
  bit [7:0] data;
  string name;

  function new(int id, bit [7:0] data, string name);
    this.id = id;
    this.data = data;
    this.name = name;
  endfunction

  function void display();
    $display("Packet id=%0d data=0x%02h name=%s", id, data, name);
  endfunction
endclass

module tb_class;
  Packet pkt;
  int counter;

  initial begin
    counter = 0;
    pkt = new(1, 8'hAB, "test_pkt");
    pkt.display();                          // line 24
    counter = counter + 1;
    $display("counter = %0d", counter);     // line 26
    $finish;
  end
endmodule
