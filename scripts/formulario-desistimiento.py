#!/usr/bin/env python3
"""Genera public/formulario-solicitud-desistimiento.pdf.

Sigue el modelo de formulario de desistimiento del anexo I.B del RDL 1/2007.
Las condiciones (app/legal/terms/page.tsx) enlazan ese PDF. Los datos del
titular son los de utils/legal/entity.ts: si cambian allí, cámbialos aquí y
vuelve a generar el archivo.

    pip install reportlab && python3 scripts/formulario-desistimiento.py
"""
from pathlib import Path
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.platypus import Paragraph
from reportlab.pdfgen import canvas

OUT = Path(__file__).resolve().parent.parent / 'public' / 'formulario-solicitud-desistimiento.pdf'
W, H = A4
X, ANCHO = 56, W - 112

c = canvas.Canvas(str(OUT), pagesize=A4, invariant=1)
c.setTitle('Formulario de desistimiento')
c.setAuthor('LS ESCUELA DE BAILES ESPJ.')
y = H - 64


def texto(t, size=10.5, bold=False, gap=8):
    global y
    p = Paragraph(t, ParagraphStyle('p', fontName='Helvetica-Bold' if bold else 'Helvetica',
                                    fontSize=size, leading=size * 1.4))
    _, h = p.wrap(ANCHO, H)
    y -= h
    p.drawOn(c, X, y)
    y -= gap


def campo(nombre, ayuda, alto=22):
    global y
    y -= alto
    c.acroForm.textfield(name=nombre, tooltip=ayuda, x=X, y=y, width=ANCHO, height=alto,
                         fontSize=10, borderWidth=0.5, fieldFlags='multiline' if alto > 30 else '')
    y -= 14


texto('Formulario de desistimiento', 18, True, 6)
texto('(Solo debe cumplimentar y enviar el presente formulario si desea desistir del contrato)', 9.5, gap=16)
texto('A la atención de:', bold=True, gap=2)
texto('LS ESCUELA DE BAILES ESPJ. (LUIS Y SARA BACHATANGO), NIF E09928052<br/>'
      'CALLE GANADEROS, 18 - 06200 ALMENDRALEJO (Badajoz), España<br/>'
      'Correo electrónico: luisysarabachatango@gmail.com', gap=16)
texto('Por la presente le comunico/comunicamos (*) que desisto de mi/desistimos de nuestro (*) contrato '
      'de prestación del siguiente servicio o suministro del siguiente contenido digital (*):', gap=6)
campo('contenido', 'Curso o servicio contratado')
texto('Número de factura o pedido, si lo conoce:', gap=4)
campo('pedido', 'Número de factura o pedido')
texto('Pedido el/recibido el (*):', gap=4)
campo('fecha_pedido', 'Fecha de la compra')
texto('Nombre del consumidor y usuario o de los consumidores y usuarios:', gap=4)
campo('nombre', 'Nombre y apellidos')
texto('Correo electrónico con el que se hizo la compra:', gap=4)
campo('email', 'Correo electrónico')
texto('Domicilio del consumidor y usuario o de los consumidores y usuarios:', gap=4)
campo('domicilio', 'Domicilio', 40)
texto('Firma del consumidor y usuario o de los consumidores y usuarios (solo si el presente formulario '
      'se presenta en papel):', gap=4)
y -= 46
c.setLineWidth(0.5)
c.line(X, y, X + 240, y)
y -= 16
texto('Fecha:', gap=4)
campo('fecha', 'Fecha de este escrito')
texto('(*) Táchese lo que no proceda.', 9, gap=0)
assert y > 30, 'no cabe en una página'
c.save()
